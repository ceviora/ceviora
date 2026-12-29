/** A value put into HTML text or a quoted attribute: the 5 characters that end or open markup are replaced */
export const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

/** The reverse of escapeHtml, for a text version made from such HTML (`&amp;` last, so nothing is decoded twice) */
export const unescapeHtml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

/** A plain-text notice as the HTML of a mail: each line escaped, in its own paragraph */
export const textToMailHtml = (text: string): string =>
  escapeHtml(text)
    .split('\n')
    .map(line => `<p>${line}</p>`)
    .join('');
