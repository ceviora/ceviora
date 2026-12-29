import type { Messages } from '@/app/lib/i18n/messages';

/**
 * The translation of a workflow rule's title and fix for the screen's language (tracked TPA-6): only a text that differs
 * from the CLI's English original comes back, so an English screen shows the original once and a rule without a
 * translation shows the original alone. The original stays on the screen, marked lang="en".
 */
export function ruleTranslation(
  m: Pick<Messages, 'workflowRules'>,
  rule: string,
  original: { title: string; fix: string | null }
): { title: string | null; fix: string | null } {
  const copy = Object.hasOwn(m.workflowRules.rules, rule)
    ? m.workflowRules.rules[rule]
    : undefined;
  return {
    title: copy && copy.title !== original.title ? copy.title : null,
    fix:
      copy && original.fix !== null && copy.fix !== original.fix
        ? copy.fix
        : null,
  };
}
