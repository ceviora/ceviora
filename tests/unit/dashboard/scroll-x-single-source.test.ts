import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A scrolling box that lacks `position: relative` lets an `sr-only` (absolute) element inside it escape the clip,
 * and the page scrolls sideways at 320px (WCAG 1.4.10; /dashboard/admin/news-feeds measured 658px).
 * Every horizontal scroller therefore takes its classes from SCROLL_X in app/dashboard/_shared/ui.ts.
 */

const repoRoot = resolve(__dirname, '../../..');
const UI_FILE = 'app/dashboard/_shared/ui.ts';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === 'node_modules' ? [] : sources(path);
    return /\.tsx$/.test(entry.name) ? [path] : [];
  });
}

describe('horizontal scroll boxes', () => {
  it('SCROLL_X is a scroller with position: relative', () => {
    const ui = readFileSync(join(repoRoot, UI_FILE), 'utf8');
    expect(ui).toMatch(
      /export const SCROLL_X\s*=\s*'[^']*\boverflow-x-auto\b[^']*'/
    );
    expect(ui).toMatch(/export const SCROLL_X\s*=\s*'[^']*\brelative\b/);
  });

  it('no .tsx under app/ spells overflow-x-auto', () => {
    const offenders = ['app']
      .flatMap(dir => sources(join(repoRoot, dir)))
      .map(file => relative(repoRoot, file))
      .filter(file =>
        readFileSync(join(repoRoot, file), 'utf8').includes('overflow-x-auto')
      );
    expect(offenders).toEqual([]);
  });
});
