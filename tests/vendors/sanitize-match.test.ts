// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  cleanSourceKey,
  cleanText,
  cleanTitle,
  httpsUrlOnDomains,
  httpsUrlOrNull,
  derivedSourceKey,
  INCIDENT_TITLE_MAX,
  SOURCE_KEY_MAX,
} from '@/app/lib/vendors/sanitize';
import { mentionsAlias, mentionsBreach, titleMatchesVendorIncident } from '@/app/lib/vendors/match';

describe('cleanText', () => {
  it('turns CR / LF / tab into a space (no header or line injection) and drops other controls', () => {
    expect(cleanText('GitHub breach\r\nBcc: attacker@example.com')).toBe('GitHub breach Bcc: attacker@example.com');
    expect(cleanText('a\u0000b\u0007c\u001bd\u007fe\u0085f\u009fg')).toBe('abcdefg');
  });

  it('removes bidi and zero-width characters', () => {
    expect(cleanText('invoice\u202egpj.exe')).toBe('invoicegpj.exe');
    expect(cleanText('a\u200bb\u200cc\u200dd\u2066e\u2069f\ufeffg\u061ch')).toBe('abcdefgh');
    expect(cleanText('x\u{E0041}y')).toBe('xy');
  });

  it('normalises to NFC and repairs lone surrogates', () => {
    expect(cleanText('e\u0301')).toBe('\u00e9');
    expect(cleanText('a\ud800b')).toBe('a\ufffdb');
  });

  it('collapses runs of spaces and trims', () => {
    expect(cleanText('  a   b  ')).toBe('a b');
  });
});

describe('cleanTitle', () => {
  it('cuts to the column by code points, never in the middle of a pair', () => {
    const title = cleanTitle('\u{1f600}'.repeat(INCIDENT_TITLE_MAX + 50));
    expect(Array.from(title).length).toBe(INCIDENT_TITLE_MAX);
    expect(title.endsWith('\u2026')).toBe(true);
    expect(title.toWellFormed()).toBe(title);
  });

  it('keeps a title at the limit as it is', () => {
    expect(cleanTitle('a'.repeat(INCIDENT_TITLE_MAX))).toBe('a'.repeat(INCIDENT_TITLE_MAX));
  });
});

describe('cleanSourceKey', () => {
  it('keeps a key that fits and hashes one that does not', () => {
    expect(cleanSourceKey('tag:example.com,2026:1')).toBe('tag:example.com,2026:1');
    const long = 'https://example.com/' + 'a'.repeat(SOURCE_KEY_MAX + 10);
    const key = cleanSourceKey(long);
    expect(key).toBe(`sha256:${createHash('sha256').update(long).digest('hex')}`);
    expect(key.length).toBeLessThanOrEqual(SOURCE_KEY_MAX);
    expect(cleanSourceKey(long)).toBe(key);
  });

  it('cleans before hashing, so a hidden character does not make a second key', () => {
    const long = 'k'.repeat(300);
    expect(cleanSourceKey(`${long}\u200b`)).toBe(cleanSourceKey(long));
  });

  it('is empty for nothing', () => {
    expect(cleanSourceKey(' \n\u200b ')).toBe('');
  });
});

describe('httpsUrlOrNull', () => {
  it('keeps only https', () => {
    expect(httpsUrlOrNull('https://example.com/a')).toBe('https://example.com/a');
    for (const bad of [
      'http://example.com',
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://example.com',
      '//example.com',
      'not a url',
      '',
      null,
      1,
    ]) {
      expect(httpsUrlOrNull(bad)).toBeNull();
    }
    expect(httpsUrlOrNull(`https://example.com/${'a'.repeat(2100)}`)).toBeNull();
  });

  it('cleans before parsing (a line break cannot hide a scheme)', () => {
    expect(httpsUrlOrNull('java\nscript:alert(1)')).toBeNull();
  });
});

describe('vendor incident match: precision and recall (CRO-3)', () => {
  const github = ['GitHub'];
  it.each([
    'GitHub Copilot adds a new model',
    'GitHub finds leaked credentials in your repositories',
    'GitHub secret scanning now detects exposed credentials',
    'New GitHub OAuth token scopes for apps',
    'How to prevent a data breach with GitHub Actions',
    'Detecting a breach: GitHub audit log best practices',
    'Malicious npm package steals SSH keys from developers',
    'Left-pad maintainer account hacked, package republished',
  ])('does not match %s', title => {
    expect(titleMatchesVendorIncident(title, github)).toBe(false);
  });

  it.each([
    'GitHub was breached',
    'GitHub: attacker stole OAuth tokens issued to a third-party integration',
    'GitHub says its internal repositories were hacked',
    'GitHub confirms customer tokens stolen',
    'GitHub confirms unauthorized access to a repository',
    'GitHub data breach affects private repositories',
  ])('matches %s', title => {
    expect(titleMatchesVendorIncident(title, github)).toBe(true);
  });

  it('matches Japanese terms, with and without spaces around the vendor name', () => {
    expect(titleMatchesVendorIncident('GitHubで不正アクセス、顧客情報が流出', github)).toBe(true);
    expect(titleMatchesVendorIncident('GitHubの情報漏洩について', github)).toBe(true);
    expect(titleMatchesVendorIncident('GitHub 認証情報の漏えいを確認', github)).toBe(true);
    expect(titleMatchesVendorIncident('個人情報の漏洩が判明 GitHub', github)).toBe(true);
    expect(titleMatchesVendorIncident('GitHubの新機能を発表', github)).toBe(false);
    expect(titleMatchesVendorIncident('GitHubが著作権侵害の通知を処理', github)).toBe(false);
  });

  it('treats a script change as a word boundary and a Latin neighbour as none', () => {
    expect(mentionsAlias('GitHubの話', github)).toBe(true);
    expect(mentionsAlias('MyGitHubの話', github)).toBe(false);
    expect(mentionsBreach('xbreach')).toBe(false);
    expect(mentionsBreach('breachの件')).toBe(true);
  });

  it('matches a Japanese alias inside Japanese text', () => {
    expect(titleMatchesVendorIncident('ギットハブで不正アクセス', ['ギットハブ'])).toBe(true);
  });
});

describe('url and key helpers', () => {
  it('httpsUrlOnDomains keeps only https on an exact vendor host', () => {
    const d = ['blog.example.com'];
    expect(httpsUrlOnDomains('https://blog.example.com/a?x=1', d)).toBe('https://blog.example.com/a?x=1');
    for (const bad of ['https://evil.example/x', 'http://blog.example.com/a', 'https://sub.blog.example.com/a', 'https://blog.example.com@evil.example/', 'https://u:p@blog.example.com/', 'javascript:alert(1)']) {
      expect(httpsUrlOnDomains(bad, d)).toBeNull();
    }
  });

  it('derivedSourceKey depends on the title and the date, and nothing else', () => {
    const date = new Date('2026-11-10T00:00:00Z');
    expect(derivedSourceKey('t', date)).toBe(derivedSourceKey('t', new Date(date)));
    expect(derivedSourceKey('t', date)).not.toBe(derivedSourceKey('u', date));
    expect(derivedSourceKey('t', date)).not.toBe(derivedSourceKey('t', null));
    expect(derivedSourceKey('t', null)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('vendor incident match', () => {
  const github = ['GitHub'];

  it('needs both the vendor and a breach term', () => {
    expect(titleMatchesVendorIncident('GitHub discloses unauthorized access to a repository', github)).toBe(true);
    expect(titleMatchesVendorIncident('Security incident affecting GitHub OAuth tokens', github)).toBe(true);
    expect(titleMatchesVendorIncident('GitHub Copilot adds a new model', github)).toBe(false);
    expect(titleMatchesVendorIncident('Retailer confirms data breach', github)).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(titleMatchesVendorIncident('GITHUB tokens STOLEN in a SECURITY INCIDENT', github)).toBe(true);
    expect(titleMatchesVendorIncident('github Credentials Exposed', github)).toBe(true);
  });

  it('matches on word boundaries only', () => {
    expect(mentionsAlias('GitHubber news', github)).toBe(false);
    expect(mentionsAlias('MyGitHub is down', github)).toBe(false);
    expect(mentionsAlias('GitHub, again', github)).toBe(true);
    expect(mentionsAlias('(GitHub)', github)).toBe(true);
    expect(mentionsBreach('Breaching the limits of speed')).toBe(false);
    expect(mentionsBreach('breached')).toBe(true);
    expect(mentionsBreach('the breach.')).toBe(true);
  });

  it('treats an alias as text, not as a pattern', () => {
    expect(mentionsAlias('Tools: c++ and java', ['C++'])).toBe(true);
    expect(mentionsAlias('cccc', ['C++'])).toBe(false);
    expect(mentionsAlias('anything at all', ['.*'])).toBe(false);
    expect(mentionsAlias('literal .* here', ['.*'])).toBe(true);
    expect(mentionsAlias('aaaa', ['(a+)+$'])).toBe(false);
    expect(mentionsAlias('x (a+)+$ y', ['(a+)+$'])).toBe(true);
    expect(mentionsAlias('node.js leak', ['Node.js'])).toBe(true);
    expect(mentionsAlias('nodexjs leak', ['Node.js'])).toBe(false);
  });

  it('does not let a long alias with pattern characters cost time', () => {
    const alias = '(a+)+$'.repeat(20);
    const started = Date.now();
    mentionsAlias('a'.repeat(5000) + '!', [alias]);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('is not fooled by hidden characters inside the words', () => {
    expect(titleMatchesVendorIncident('Git\u200bHub bre\u202each', github)).toBe(true);
  });

  it('matches a multi-word alias and a multi-word term', () => {
    expect(titleMatchesVendorIncident('Vercel Inc. reports Security Incident', ['Vercel Inc.'])).toBe(true);
    expect(titleMatchesVendorIncident('Vercel reports security  incident', ['Vercel'])).toBe(true);
  });
});
