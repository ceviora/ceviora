// @vitest-environment node
// The lines of an .npmrc or .yarnrc.yml that hold a token, read in time that grows with the length of the line.
import { describe, expect, it } from 'vitest';
import { plainTokenLines } from '../../../cli/lib/workflow-rules.mjs';

describe('plainTokenLines', () => {
  it.each([
    ['npmrc', `_authToken=a${' '.repeat(200_000)}x`],
    ['npmrc', `_authToken=${' '.repeat(200_000)}a\rb\rc`],
    ['npmrc', `${':_auth='.repeat(100_000)}a\u2028b`],
    ['yarnrc', `npmAuthToken: a${' '.repeat(200_000)}x`],
    ['yarnrc', `npmAuthToken:${' '.repeat(200_000)}a\u2029b\rc`],
  ])('%s, a long line (%#)', (kind, line) => {
    const start = process.threadCpuUsage();
    plainTokenLines(line, kind);
    const used = process.threadCpuUsage(start);
    expect((used.user + used.system) / 1000).toBeLessThan(2_000);
  });

  it.each([
    ['npmrc', '_authToken=secret', [1]],
    ['npmrc', 'a=b\n//npm.example/:_authToken = "secret" # why', [2]],
    ['npmrc', '//npm.example/:_authToken=${TOKEN}', []],
    ['npmrc', '//npm.example/:_password=', []],
    ['npmrc', ':_auth=${TOKEN}\r:_auth=a', [1]],
    ['yarnrc', 'npmAuthToken: secret', [1]],
    ['yarnrc', "npmAuthToken: '${T}'", []],
  ])('%s %j: lines %j', (kind, text, lines) => {
    expect(plainTokenLines(text, kind)).toEqual(lines);
  });
});
