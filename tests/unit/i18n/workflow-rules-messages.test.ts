/**
 * The translations of the workflow rules (tracked TPA-6): every rule of the CLI has a Japanese title and fix, the
 * dictionary names no rule the CLI does not have, and the English side is the CLI's original itself.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RULES } from '../../../cli/lib/workflow-rules.mjs';
import workflowRules from '@/app/lib/i18n/messages/workflowRules';

const ids = Object.keys(RULES).sort();

/**
 * The English each translation was made from (sha256 of `title + "\n" + fix`, first 16 hex). When the CLI rewrites a
 * rule's text, translate it again (app/lib/i18n/messages/workflowRules.ts), copy the new English, and write the new
 * digest here.
 */
const TRANSLATED_FROM: Record<string, string> = {
  'pwn-request': 'cf2620f363c7eb0d',
  'unpinned-action': '99589620dd2685e3',
  permissions: '234dc9003be84e7f',
  'script-injection': '68855d9ef8f37c51',
  'secrets-exposure': 'e028a8b63285af1c',
  'checkout-credentials': 'bdf632fcae56a9bb',
  'self-hosted-runner': '43c76a3150aa65c8',
  'pr-target-cache': '4c8522831e175009',
  'install-scripts': 'cbbcd4f5a0191dce',
  'npmrc-token': '666e998922fc19db',
};

describe('the workflow rule translations', () => {
  it('cover exactly the rules of the CLI', () => {
    expect(Object.keys(workflowRules.ja.rules).sort()).toEqual(ids);
    expect(Object.keys(workflowRules.en.rules).sort()).toEqual(ids);
  });

  it.each(ids)(
    '%s has a Japanese title and fix that differ from the English',
    id => {
      const ja = workflowRules.ja.rules[id]!;
      const rule = (RULES as Record<string, { title: string; fix: string }>)[
        id
      ]!;
      expect(ja.title.trim()).not.toBe('');
      expect(ja.fix.trim()).not.toBe('');
      expect(ja.title).not.toBe(rule.title);
      expect(ja.fix).not.toBe(rule.fix);
      expect(workflowRules.en.rules[id]).toEqual({
        title: rule.title,
        fix: rule.fix,
      });
    }
  );

  it.each(ids)(
    '%s is translated from the English the CLI has now (translate again when it changes)',
    id => {
      const rule = (RULES as Record<string, { title: string; fix: string }>)[
        id
      ]!;
      const digest = createHash('sha256')
        .update(`${rule.title}\n${rule.fix}`)
        .digest('hex')
        .slice(0, 16);
      expect(digest).toBe(TRANSLATED_FROM[id]);
    }
  );
});
