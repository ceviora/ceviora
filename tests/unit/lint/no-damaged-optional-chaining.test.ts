// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// The lint rule that keeps the optional-chaining dot out of strings and templates. The damaged text is assembled
// here so that this file does not trip the rule itself.
const DAMAGED = ['cisa', 'gov'].join('?.');

async function messages(code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(code, {
    filePath: 'lib/__probe__.ts',
  });
  return result!.messages
    .filter(m => m.ruleId === 'no-restricted-syntax')
    .map(m => m.message);
}

describe('no-restricted-syntax: damaged optional chaining in text', () => {
  it('flags a string literal with the damaged text', async () => {
    expect(await messages(`export const host = '${DAMAGED}';\n`)).toHaveLength(
      1
    );
  });

  it('flags the text part of a template literal', async () => {
    expect(
      await messages(`export const t = \`${DAMAGED} \${1}\`;\n`)
    ).toHaveLength(1);
  });

  it('allows real optional chaining and ordinary text', async () => {
    const code = [
      'export const a = (o?: { p?: string }) => o' + '?.' + 'p;',
      "export const b = 'cisa.gov';",
      "export const c = `${'x'}?`;",
      '',
    ].join('\n');
    expect(await messages(code)).toHaveLength(0);
  });
});
