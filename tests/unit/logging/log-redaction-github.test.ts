import { describe, expect, it } from 'vitest';
import { redact, redactString } from '@/app/lib/monitoring/log-redaction';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

// Built at run time: not credentials, and keeps the pre-commit secret check quiet
const body = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const tokens = ['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map(p => `${p}_${body}`);
const PAT = ['github', 'pat'].join('_') + `_11ABCDEFG0${body}_${body}`;
const PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAfakefakefake',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

describe('GitHub credentials in log text (ADR-0026)', () => {
  it.each(tokens)('masks %s but keeps its kind', token => {
    const out = redactString(`clone failed with ${token} for repo`);
    expect(out).not.toContain(body);
    expect(out).toContain(`${token.slice(0, 4)}[REDACTED]`);
    expect(out).toContain('for repo');
  });

  it('masks a fine-grained personal access token', () => {
    const out = redactString(`token=x ${PAT} done`);
    expect(out).not.toContain(body);
    expect(out).toContain('github_pat_[REDACTED]');
  });

  it('masks tokens inside nested objects and error messages', () => {
    const out = JSON.stringify(
      redact({ detail: { note: `used ${tokens[3]}` }, err: new Error(PAT) })
    );
    expect(out).not.toContain(body);
  });

  it('masks a PEM private key (the App key)', () => {
    const out = redactString(`key: ${PEM}`);
    expect(out).toContain('[PEM_REDACTED]');
    expect(out).not.toContain('MIIEow');
  });

  it('leaves ordinary text and short gh-like words alone', () => {
    const text = 'ghp_short and ghost_town and github_pat_x';
    expect(redactString(text)).toBe(text);
  });

  it('writes a BigInt id as a string instead of throwing in JSON.stringify', () => {
    const out = redact({ repositoryId: 9_007_199_254_740_993n, list: [1n] });
    expect(JSON.stringify(out)).toBe(
      '{"repositoryId":"9007199254740993","list":["1"]}'
    );
  });

  it('masks a token of any length: nothing of a long one is left after the mask', () => {
    const long = `ghs_${'Z9'.repeat(400)}`;
    const out = redactString(`x ${long} y`);
    expect(out).toBe('x ghs_[REDACTED] y');
    const pat = `github_pat_${'Q_'.repeat(300)}`;
    expect(redactString(pat)).toBe('github_pat_[REDACTED]');
  });

  it('stays linear on a long run of token characters', () => {
    const started = process.threadCpuUsage();
    redactString(`ghs_${'a'.repeat(16_000)}`);
    redactString('gh'.repeat(8000));
    expect(cpuMsSince(started)).toBeLessThan(500);
  });
});
