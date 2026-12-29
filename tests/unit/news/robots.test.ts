/**
 * The robots.txt reader (RFC 9309): group choice, rule syntax, longest match, Allow on a tie, `*` and `$`.
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import {
  MAX_PATTERN_CHARS,
  MAX_RULES,
  isPathAllowed,
  normalizeRobotsPath,
  agentProduct,
  parseRobots,
  parseRobotsResult,
  patternMatches,
  policyAllows,
} from '@/app/lib/news/robots';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const AGENT = 'Ceviora-RSS';
const allowed = (text: string, path: string, token = AGENT) =>
  isPathAllowed(parseRobots(text, token), path);

describe('patternMatches', () => {
  it.each([
    // [pattern, path, matches]  (RFC 9309 section 2.2.3 examples)
    ['/', '/', true],
    ['/', '/anything', true],
    ['/fish', '/fish', true],
    ['/fish', '/fish.html', true],
    ['/fish', '/fish/salmon.html', true],
    ['/fish', '/fishheads', true],
    ['/fish', '/Fish.asp', false],
    ['/fish', '/catfish', false],
    ['/fish/', '/fish/', true],
    ['/fish/', '/fish/?id=anything', true],
    ['/fish/', '/fish', false],
    ['/fish/', '/fish.html', false],
    ['/*.php', '/filename.php', true],
    ['/*.php', '/folder/filename.php', true],
    ['/*.php', '/folder/filename.php?parameters', true],
    ['/*.php', '/folder/any.php.file.html', true],
    ['/*.php', '/filename.php/', true],
    ['/*.php', '/windows.PHP', false],
    ['/*.php$', '/filename.php', true],
    ['/*.php$', '/folder/filename.php', true],
    ['/*.php$', '/filename.php?parameters', false],
    ['/*.php$', '/filename.php/', false],
    ['/*.php$', '/filename.php5', false],
    ['/*.php$', '/windows.PHP', false],
    ['/fish*.php', '/fish.php', true],
    ['/fish*.php', '/fishheads/catfish.php?parameters', true],
    ['/fish*.php', '/Fish.PHP', false],
    ['/a*b*c', '/a-b-c', true],
    ['/a*b*c', '/a-c-b', false],
    ['/a*b*c$', '/xaxbxc', false],
    ['/a*b*c$', '/axbxc', true],
    ['*', '/x', true],
    ['*$', '/x', true],
    ['/$', '/', true],
    ['/$', '/index', false],
    ['/a$b', '/a$b', true], // a `$` that is not last is a plain character
  ])('%s vs %s -> %s', (pattern, path, expected) => {
    expect(patternMatches(pattern, path)).toBe(expected);
  });

  it('is fast enough for a hostile pattern', () => {
    const pattern = `/${'a*'.repeat(500)}b`;
    const path = `/${'a'.repeat(5000)}`;
    const started = process.threadCpuUsage();
    expect(patternMatches(pattern, path)).toBe(false);
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });
});

describe('longest match, and Allow on a tie (RFC 9309 2.2.2)', () => {
  it.each([
    // [robots.txt, path, allowed]
    ['User-agent: *\nAllow: /p\nDisallow: /', '/page', true], // the RFC example
    ['User-agent: *\nAllow: /folder\nDisallow: /folder', '/folder/page', true], // same length: Allow
    ['User-agent: *\nAllow: /page\nDisallow: /*.htm', '/page.htm', false], // the longer one decides
    ['User-agent: *\nDisallow: /*.htm\nAllow: /page', '/page.htm', false], // order does not matter
    [
      'User-agent: *\nDisallow: /feed\nAllow: /feed/public',
      '/feed/public/a',
      true,
    ],
    [
      'User-agent: *\nDisallow: /feed\nAllow: /feed/public',
      '/feed/private',
      false,
    ],
    ['User-agent: *\nDisallow: /', '/anything', false],
    ['User-agent: *\nDisallow:', '/anything', true], // an empty Disallow allows everything
    ['User-agent: *\nAllow:', '/anything', true],
    ['User-agent: *\nDisallow: /private', '/public', true],
    ['', '/anything', true],
  ])('%j %s -> %s', (text, path, expected) => {
    expect(allowed(text, path)).toBe(expected);
  });

  it('matches the query string too', () => {
    expect(allowed('User-agent: *\nDisallow: /*?utm=', '/feed?utm=1')).toBe(
      false
    );
    expect(allowed('User-agent: *\nDisallow: /*?utm=', '/feed')).toBe(true);
  });
});

describe('the group of the product token', () => {
  const FILE = [
    'User-agent: *',
    'Disallow: /',
    '',
    'User-agent: Ceviora-RSS',
    'Allow: /feed',
    'Disallow: /',
  ].join('\n');
  const STAR_FILE =
    'User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /x';

  it('uses the token group and ignores `*` when there is one', () => {
    expect(allowed(FILE, '/feed/atom')).toBe(true);
    expect(allowed(FILE, '/other')).toBe(false);
  });

  it('falls back to `*` when no group names the token', () => {
    expect(allowed(STAR_FILE, '/x/y')).toBe(false);
    expect(allowed(STAR_FILE, '/y')).toBe(true);
  });

  it('matches the token without regard to case', () => {
    expect(allowed('USER-AGENT: ceviora-rss\nDISALLOW: /', '/a')).toBe(false);
    expect(allowed('user-agent: CEVIORA-RSS\ndisallow: /', '/a')).toBe(false);
  });

  it('does not treat another name as the token', () => {
    expect(allowed('User-agent: Ceviora-RSS-extra\nDisallow: /', '/a')).toBe(
      true
    );
    expect(allowed('User-agent: Ceviora\nDisallow: /', '/a')).toBe(true);
  });

  it('shares one group among consecutive user-agent lines', () => {
    expect(
      allowed(
        'User-agent: a\nUser-agent: Ceviora-RSS\nUser-agent: b\nDisallow: /',
        '/x'
      )
    ).toBe(false);
  });

  it('merges groups of the same agent', () => {
    const text =
      'User-agent: Ceviora-RSS\nDisallow: /a\n\nUser-agent: other\nDisallow: /\n\nUser-agent: Ceviora-RSS\nDisallow: /b';
    expect(allowed(text, '/a')).toBe(false);
    expect(allowed(text, '/b')).toBe(false);
    expect(allowed(text, '/c')).toBe(true);
  });

  it('a token group with no rule means no restriction, and `*` is not read', () => {
    expect(
      allowed(
        'User-agent: Ceviora-RSS\nDisallow:\n\nUser-agent: *\nDisallow: /',
        '/x'
      )
    ).toBe(true);
    // a blank line is not a group separator: two user-agent lines in a row share their rules (RFC 9309 2.2.1)
    expect(
      allowed('User-agent: Ceviora-RSS\n\nUser-agent: *\nDisallow: /', '/x')
    ).toBe(false);
  });

  it('a group that names both applies once, as the token group', () => {
    expect(
      allowed('User-agent: *\nUser-agent: Ceviora-RSS\nDisallow: /x', '/x')
    ).toBe(false);
  });

  it('ignores a rule that comes before any user-agent line', () => {
    expect(allowed('Disallow: /\nUser-agent: *\nDisallow: /x', '/y')).toBe(
      true
    );
  });

  it('starts a new group at a user-agent line that follows a rule', () => {
    const text =
      'User-agent: other\nDisallow: /\nUser-agent: Ceviora-RSS\nDisallow: /only-us';
    expect(allowed(text, '/a')).toBe(true);
    expect(allowed(text, '/only-us')).toBe(false);
  });
});

describe('lines that cannot be read are ignored', () => {
  it.each([
    ['no colon', 'User-agent: *\nDisallow /y\nDisallow: /x'],
    [
      'an unknown field',
      'User-agent: *\nCrawl-delay: 10\nHost: x\nDisallow: /x',
    ],
    [
      'a pattern that does not start with / or *',
      'User-agent: *\nDisallow: y\nDisallow: http://a/\nDisallow: /x',
    ],
    ['binary noise', 'User-agent: *\n\u0000\u0001\u0002\nDisallow: /x\n￿'],
    [
      'a comment',
      '# User-agent: *\n# Disallow: /\nUser-agent: *\nDisallow: /x # not /y',
    ],
  ])('%s', (_name, text) => {
    expect(allowed(text, '/y')).toBe(true);
    expect(allowed(text, '/x')).toBe(false);
  });

  it('reads CRLF, CR and a BOM', () => {
    const text = '﻿User-agent: *\r\nDisallow: /a\rDisallow: /b\r\n';
    expect(allowed(text, '/a')).toBe(false);
    expect(allowed(text, '/b')).toBe(false);
  });

  it('tolerates spaces around the colon and the value', () => {
    expect(allowed('User-agent :  *  \n  Disallow :   /x   ', '/x')).toBe(
      false
    );
  });

  it('drops a pattern over the length limit and bounds the count of rules', () => {
    const long = `/${'a'.repeat(MAX_PATTERN_CHARS)}`;
    expect(parseRobots(`User-agent: *\nDisallow: ${long}`, AGENT)).toEqual([]);
    const many = Array.from(
      { length: MAX_RULES + 50 },
      (_v, i) => `Disallow: /p${i}`
    ).join('\n');
    expect(parseRobots(`User-agent: *\n${many}`, AGENT)).toHaveLength(
      MAX_RULES
    );
  });
});

describe('normalizeRobotsPath', () => {
  it.each([
    ['/a%7ez', '/a~z'],
    ['/a%2fz', '/a%2Fz'],
    ['/%E3%81%82', '/%E3%81%82'],
    ['/あ', '/%E3%81%82'],
    ['/a b', '/a%20b'],
    ['/a"b<c>d`e{f}g', '/a%22b%3Cc%3Ed%60e%7Bf%7Dg'],
    ['/a*b$', '/a*b$'], // `*` and `$` are the pattern's own characters
  ])('%s -> %s', (input, expected) => {
    expect(normalizeRobotsPath(input)).toBe(expected);
  });

  it('matches a rule written in UTF-8 against the encoded path of a URL', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /あ', AGENT);
    const policy = { kind: 'rules' as const, rules };
    expect(policyAllows(policy, new URL('https://x.example/あ/f'))).toBe(false);
    expect(policyAllows(policy, new URL('https://x.example/%7Efine'))).toBe(
      true
    );
  });

  it('does not fail on a lone surrogate', () => {
    expect(() => normalizeRobotsPath('/\uD800')).not.toThrow();
  });
});

describe('policyAllows', () => {
  it('allow-all allows everything; an empty path is "/"', () => {
    expect(
      policyAllows({ kind: 'allow-all' }, new URL('https://x.example/a?b=1'))
    ).toBe(true);
    const rules = parseRobots('User-agent: *\nDisallow: /$', AGENT);
    expect(
      policyAllows({ kind: 'rules', rules }, new URL('https://x.example'))
    ).toBe(false);
  });

  it('judges path and query together', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /feed?', AGENT);
    const policy = { kind: 'rules' as const, rules };
    expect(policyAllows(policy, new URL('https://x.example/feed?a=1'))).toBe(
      false
    );
    expect(policyAllows(policy, new URL('https://x.example/feed'))).toBe(true);
  });
});

describe('the product of a user-agent value (CRO-1)', () => {
  it.each([
    ['Ceviora-RSS', 'ceviora-rss'],
    ['Ceviora-RSS/1.0', 'ceviora-rss'],
    ['Ceviora-RSS/0.1.0 (+https://x.example/c)', 'ceviora-rss'],
    ['  ceviora-rss ', 'ceviora-rss'],
    ['Ceviora-RSS-extra', 'ceviora-rss-extra'],
    ['Googlebot_News/2', 'googlebot_news'],
    ['*', '*'],
    ['*/1', ''],
    ['', ''],
    ['1bot', ''],
  ])('%j -> %j', (value, expected) => {
    expect(agentProduct(value.trim())).toBe(expected);
  });

  it.each([
    'Ceviora-RSS/1.0',
    'Ceviora-RSS/0.1.0 (+https://x.example/c)',
    'ceviora-rss/9',
  ])('%s is the group of the token', value => {
    expect(allowed(`User-agent: ${value}\nDisallow: /x`, '/x')).toBe(false);
    // and it wins over `*`
    expect(
      allowed(
        `User-agent: *\nDisallow: /\n\nUser-agent: ${value}\nDisallow:`,
        '/x'
      )
    ).toBe(true);
  });

  it('does not match a longer product name', () => {
    expect(allowed('User-agent: Ceviora-RSS-extra/1\nDisallow: /x', '/x')).toBe(
      true
    );
    expect(allowed('User-agent: Ceviora-RSSX\nDisallow: /x', '/x')).toBe(true);
  });
});

describe('characters a URL escapes (CRO-2)', () => {
  it.each([
    ['Disallow: /a b', 'https://x.example/a b'], // the URL turns the space into %20
    ['Disallow: /a%20b', 'https://x.example/a b'],
    ['Disallow: /a b', 'https://x.example/a%20b'],
    ['Disallow: /{id}', 'https://x.example/{id}'],
    ['Disallow: /x"y', 'https://x.example/x"y'],
    ['Disallow: /a<b>', 'https://x.example/a<b>'],
    ['Disallow: /feed?q={a}', 'https://x.example/feed?q={a}'],
    ['Disallow: /x`y', 'https://x.example/x`y'],
  ])('%s blocks %s', (rule, url) => {
    const rules = parseRobots(`User-agent: *\n${rule}`, AGENT);
    expect(policyAllows({ kind: 'rules', rules }, new URL(url))).toBe(false);
  });
});

describe('a file with too many rules is reported (CRO-3)', () => {
  const lines = (n: number, agent: string) =>
    `User-agent: ${agent}\n${Array.from({ length: n }, (_v, i) => `Disallow: /p${i}`).join('\n')}`;

  it('reports overflow for the rules that apply to the agent', () => {
    expect(parseRobotsResult(lines(MAX_RULES, '*'), AGENT).overflow).toBe(
      false
    );
    expect(parseRobotsResult(lines(MAX_RULES + 1, '*'), AGENT).overflow).toBe(
      true
    );
    expect(parseRobotsResult(lines(MAX_RULES + 1, AGENT), AGENT).overflow).toBe(
      true
    );
  });

  it('does not report the rules of another agent, or of `*` when the token has its own group', () => {
    expect(
      parseRobotsResult(lines(MAX_RULES + 10, 'googlebot'), AGENT).overflow
    ).toBe(false);
    const text = `${lines(MAX_RULES + 10, '*')}\n\nUser-agent: ${AGENT}\nDisallow: /a`;
    const result = parseRobotsResult(text, AGENT);
    expect(result.overflow).toBe(false);
    expect(result.rules).toEqual([{ allow: false, pattern: '/a' }]);
  });
});

describe('percent-encoding is counted before the length limit (SEC-1)', () => {
  it('drops a pattern that is within the limit as written but over it as encoded', () => {
    const wide = `/${'あ'.repeat(300)}`; // 301 characters as written, 2701 as encoded
    expect(wide.length).toBeLessThan(MAX_PATTERN_CHARS);
    expect(parseRobots(`User-agent: *\nDisallow: ${wide}`, AGENT)).toEqual([]);
  });

  it('keeps one that fits once encoded', () => {
    const fits = `/${'あ'.repeat(200)}`; // 1801 as encoded
    const rules = parseRobots(`User-agent: *\nDisallow: ${fits}`, AGENT);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.pattern.length).toBeLessThanOrEqual(MAX_PATTERN_CHARS);
  });
});

describe('a hostile file costs little (SEC-2)', () => {
  // Not a wall-clock limit (a loaded machine fails it for no reason): the parse of 2n lines is timed against n lines.
  // Linear work gives a ratio of 2 to 2.5, a quadratic one (an agents list searched per rule) 4. Each size is timed
  // RUNS times in turn and the best is kept, so a busy stretch of the machine slows both; a ratio over the limit is
  // measured again (a quadratic parser is over it every time, a slow moment is not).
  const RUNS = 9;
  const LIMIT = 3.5;
  const ATTEMPTS = 3;
  const time = (text: string): number => {
    const started = performance.now();
    parseRobotsResult(text, AGENT);
    return performance.now() - started;
  };
  const growth = (build: (n: number) => string): number => {
    const small = build(50_000);
    const large = build(100_000);
    time(build(5_000)); // warm up the JIT, so the small size is not the slow one
    let ratio = Infinity;
    for (let attempt = 0; attempt < ATTEMPTS && ratio >= LIMIT; attempt++) {
      let fastestSmall = Infinity;
      let fastestLarge = Infinity;
      for (let i = 0; i < RUNS; i++) {
        fastestSmall = Math.min(fastestSmall, time(small));
        fastestLarge = Math.min(fastestLarge, time(large));
      }
      ratio = Math.min(ratio, fastestLarge / fastestSmall);
    }
    return ratio;
  };

  it('reads user-agent and allow lines in linear time when the group is not ours', () => {
    const build = (n: number) =>
      `${'User-agent: bot\n'.repeat(n)}${'Allow: /p\n'.repeat(n)}`;
    expect(parseRobotsResult(build(50_000), AGENT).rules).toEqual([]);
    expect(growth(build)).toBeLessThan(LIMIT);
  });

  it('and when the group is ours, at most MAX_RULES are kept, in linear time', () => {
    const build = (n: number) =>
      `${'User-agent: bot\n'.repeat(n)}User-agent: ${AGENT}\n${'Allow: /p\n'.repeat(n)}`;
    const result = parseRobotsResult(build(50_000), AGENT);
    expect(result.rules).toHaveLength(MAX_RULES);
    expect(result.overflow).toBe(true);
    expect(growth(build)).toBeLessThan(LIMIT);
  });
});
