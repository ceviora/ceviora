import { describe, expect, it } from 'vitest';
import { evaluate, satisfies } from '../../../scripts/lib/license-policy.mjs';

describe('satisfies', () => {
  it.each([
    ['MIT', true],
    ['Apache-2.0', true],
    ['BSD-3-Clause', true],
    ['(MPL-2.0 OR Apache-2.0)', true],
    ['(MIT OR GPL-3.0-or-later)', true],
    ['MIT and ISC', true],
    ['(MIT AND Zlib)', false],
    ['GPL-3.0-only', false],
    ['LGPL-3.0-or-later', false],
    ['Unknown', false],
    ['', false],
    ['((MIT OR ISC) AND Zlib)', false],
    // 外側の括弧の除去が対でない括弧をはがしても、括弧の残る式は不可（fail-closed）
    ['(MIT OR GPL-3.0-only) AND (GPL-3.0-only OR LGPL-3.0-only)', false],
    ['(MIT OR ISC', false],
    ['mit', false],
    ['Apache-2.0 WITH LLVM-exception', false],
  ])('%s → %s', (expr, ok) => {
    expect(satisfies(expr)).toBe(ok);
  });

  it('treats non-string input as not allowed', () => {
    expect(satisfies(undefined)).toBe(false);
  });
});

describe('evaluate', () => {
  const report = {
    MIT: [{ name: 'a', versions: ['1.0.0'] }],
    'GPL-3.0-only': [{ name: 'gpl-pkg', versions: ['2.0.0'] }],
    'LGPL-3.0-or-later': [{ name: 'libvips', versions: ['1.3.4'] }],
  };

  it('reports dependencies outside the allowlist without an exception', () => {
    const r = evaluate(report, [
      { name: 'libvips', license: 'LGPL-3.0-or-later' },
    ]);
    expect(r.violations).toEqual([
      { name: 'gpl-pkg', versions: ['2.0.0'], license: 'GPL-3.0-only' },
    ]);
    expect(r.stale).toEqual([]);
  });

  it('needs a new review when an excepted package changes its license', () => {
    const r = evaluate(
      { 'GPL-3.0-only': [{ name: 'libvips', versions: ['2.0.0'] }] },
      [{ name: 'libvips', license: 'LGPL-3.0-or-later' }]
    );
    expect(r.violations).toHaveLength(1);
    expect(r.stale).toEqual([
      { name: 'libvips', license: 'LGPL-3.0-or-later' },
    ]);
  });

  it('matches a prefix exception only when marked as prefix', () => {
    const report = {
      'LGPL-3.0-or-later': [
        { name: '@img/sharp-libvips-linux-arm64', versions: ['1.3.4'] },
      ],
    };
    const base = { name: '@img/sharp-libvips-', license: 'LGPL-3.0-or-later' };
    expect(evaluate(report, [{ ...base, match: 'prefix' }]).violations).toEqual(
      []
    );
    expect(evaluate(report, [base]).violations).toHaveLength(1);
  });

  it('pins the versions when the exception lists them', () => {
    const ex = [{ name: 'buffers', license: 'Unknown', versions: ['0.1.1'] }];
    const at = (v: string) => ({
      Unknown: [{ name: 'buffers', versions: [v] }],
    });
    expect(evaluate(at('0.1.1'), ex).violations).toEqual([]);
    expect(evaluate(at('0.2.0'), ex).violations).toHaveLength(1);
  });

  it('passes an empty report', () => {
    expect(evaluate({}, [])).toEqual({ violations: [], stale: [] });
  });
});
