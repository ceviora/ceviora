// @vitest-environment node
/**
 * yaml resolves each alias by a walk from the start of the document, so the cost grows with the aliases times the
 * document. The parse refuses a document that has an alias inside an anchored collection, more than 2500 alias nodes and
 * anchored nodes together, or aliases that stand for more than 500 000 nodes in all (ADR-0028 section 2).
 */
import { describe, expect, it } from 'vitest';
import { parseWorkflow } from '../../../cli/lib/workflow-audit.mjs';

const ALIASES = /too many YAML aliases \(possible alias expansion attack\)/;
const accepts = (src: string) => expect(() => parseWorkflow(src)).not.toThrow();
const refuses = (src: string) =>
  expect(() => parseWorkflow(src)).toThrow(ALIASES);

/** `e: &e []` and `uses` aliases of it. */
const emptyUses = (uses: number) =>
  'on: push\ne: &e []\nb:\n' + ' - *e\n'.repeat(uses);
/** `anchors` anchored scalars, then `aliases` aliases (one anchor after another). */
const scalars = (anchors: number, aliases: number) => {
  let s = 'on: push\na:\n';
  for (let i = 0; i < anchors; i++) s += ` - &a${i} x\n`;
  s += 'b:\n';
  for (let i = 0; i < aliases; i++) s += ` - *a${i % anchors}\n`;
  return s;
};
/** `groups` anchored scalars with `per` aliases each, one group after another. */
const interleaved = (groups: number, per: number) => {
  let s = 'on: push\na:\n';
  for (let g = 0; g < groups; g++) {
    s += ` - &s${g} x\n`;
    for (let k = 0; k < per; k++) s += ` - *s${g}\n`;
  }
  return s;
};
/** An anchored flow sequence of `nodes` nodes (itself and `nodes - 1` scalars). */
const flow = (name: string, nodes: number) =>
  `${name}: &${name} [${'0,'.repeat(nodes - 2)}0]\n`;
const uses = (name: string, n: number) => ` - *${name}\n`.repeat(n);
/** An anchored sequence of `inner` empty sequences, aliased `n` times. */
const emptyOnly = (n: number, inner: number) =>
  'on: push\ns: &s [' + '[],'.repeat(inner) + '[]]\nu:\n' + ' - *s\n'.repeat(n);

const cpuMs = (fn: () => void) => {
  const before = process.threadCpuUsage();
  fn();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
};

describe('the number of alias nodes and anchored nodes', () => {
  it('accepts 2500 of them and refuses 2501 (an empty sequence and its aliases)', () => {
    accepts(emptyUses(2499));
    refuses(emptyUses(2500));
  });

  it('counts anchored scalars and aliases together', () => {
    accepts(scalars(2400, 100));
    refuses(scalars(2401, 100));
  });

  it('accepts 50 anchors that are used 49 times each (2500)', () => {
    accepts(interleaved(50, 49));
  });
});

describe('the nodes that the aliases stand for', () => {
  const head = 'on: push\n';
  it('accepts 500 000 (two sequences of 10 000 nodes, 25 uses each)', () => {
    accepts(
      head +
        flow('a', 10000) +
        flow('b', 10000) +
        'u:\n' +
        uses('a', 25) +
        uses('b', 25)
    );
  });

  it('refuses 26 uses of the first and 25 of the second', () => {
    refuses(
      head +
        flow('a', 10000) +
        flow('b', 10000) +
        'u:\n' +
        uses('a', 26) +
        uses('b', 25)
    );
  });

  it('accepts a sequence of 198 empty sequences used 2499 times', () => {
    accepts(emptyOnly(2499, 198));
  });

  it('refuses a sequence of 10 000 empty sequences used 2499 times', () => {
    refuses(emptyOnly(2499, 10000));
  });
});

describe('an alias inside an anchored collection', () => {
  it('is refused', () => {
    refuses('on: push\na: &a [x]\nb: &b [*a]\n');
  });

  it('is refused in a mapping too', () => {
    refuses('on: push\na: &a x\nb: &b {k: *a}\n');
  });

  it('is not refused when the anchored collection holds an anchor but no alias', () => {
    accepts(
      'on: push\njobs:\n  j: &job\n    steps:\n      - &co {uses: x}\nk:\n  - *co\n  - *job\n'
    );
  });

  it('is not refused when the alias comes after the anchored collection ended', () => {
    accepts('on: push\na: &a [x]\nb: [*a]\n');
  });
});

describe('forms that cost a lot', () => {
  it.each([
    ['600 anchors, 49 aliases each', scalars(600, 600 * 49)],
    ['80 000 anchors and 1000 aliases', scalars(80000, 1000)],
    [
      '50 aliases in an anchored sequence, used 50 times',
      'on: push\ne: &e []\ns: &s\n' +
        ' - *e\n'.repeat(50) +
        'u:\n' +
        ' - *s\n'.repeat(50),
    ],
    [
      '400 nested anchors around 200 000 nodes',
      (() => {
        let s = 'on: push\ns: ';
        for (let i = 0; i < 400; i++) s += `&n${i} [`;
        s += '0,'.repeat(200000) + '0' + ']'.repeat(400) + '\nu:\n';
        for (let i = 0; i < 400; i++) s += ` - *n${i}\n`;
        return s;
      })(),
    ],
  ])('refuses %s', (_, src) => {
    refuses(src);
  });

  it('refuses 600 anchors x 49 aliases within 5 seconds of CPU time (main took 10 s)', () => {
    const src = interleaved(600, 49);
    const used = cpuMs(() => {
      expect(() => parseWorkflow(src)).toThrow(ALIASES);
    });
    expect(used).toBeLessThan(5000);
  });
});

describe('the limit that yaml keeps (50 uses of one anchor)', () => {
  it('refuses an anchored scalar and 51 aliases of it, inside the three limits', () => {
    refuses('on: push\na: &a x\nb:\n' + ' - *a\n'.repeat(51));
  });

  it('accepts 49 aliases of one anchored scalar', () => {
    accepts('on: push\na: &a x\nb:\n' + ' - *a\n'.repeat(49));
  });
});

describe('one node over the expanded limit', () => {
  it('refuses 500 001 nodes (25 + 25 uses of two sequences and an alias of a scalar)', () => {
    refuses(
      'on: push\n' +
        flow('a', 10000) +
        flow('b', 10000) +
        'c: &c x\nu:\n' +
        uses('a', 25) +
        uses('b', 25) +
        uses('c', 1)
    );
  });
});
