// How an example value is told apart from a real secret (the list of the reasons is in secret-rules.mjs).

const WORD =
  /example|sample|dummy|placeholder|change-?me|redacted|fake|your[-_ ]?(?:token|key|secret|api|password)|your[-_]|replace[-_]?me|insert|todo|fixme/i;
const TEMPLATE = /<[^>]*>|\$\{|\{\{|%[A-Za-z_]+%|x{4,}|\*{3,}|\.{3,}/i;
const SEQUENCE = /0123456789|1234567890|abcdefghij/i;

/** Why `secret` looks like an example rather than a credential, or null. `before` / `after` are the text around it. */
export function placeholderReason(secret, before = '', after = '') {
  if (WORD.test(secret)) return 'example word';
  if (TEMPLATE.test(secret)) return 'template or filler';
  if (before.endsWith('<') && after.startsWith('>')) return 'angle brackets';
  if (before.endsWith('${') || before.endsWith('{{')) return 'template';
  if (/(.)\1{7,}/.test(secret)) return 'repeated character';
  if (SEQUENCE.test(secret)) return 'sequence';
  if (secret.length >= 16 && new Set(secret.toLowerCase()).size < 6)
    return 'low variety';
  return null;
}

/**
 * Is `text`, the random part of a key, an example? In random text one short word stands by chance now and then (one key
 * in some thousands); a second one, a long one, or a run does not.
 */
export const isExampleKey = text =>
  placeholderReason(
    text.slice(0, 70).replace(/fake|todo|dummy|fixme|x{4,7}/i, '')
  ) !== null;
