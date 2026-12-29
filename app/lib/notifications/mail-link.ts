/**
 * ADR-0031: the origin that links in e-mail point to. It is the validated application origin (`validatedAppBaseUrl`:
 * https, no credentials, query or fragment) or null; a mail never carries a link built from a value that failed the
 * check (`javascript:…`, no scheme, unset). The mail is sent anyway, with the place named in words. The missing
 * origin is a configuration error, logged once per process.
 */
import { validatedAppBaseUrl } from '@/lib/config/app-url';
import { logger } from '@/app/lib/monitoring/logger';

let reported = false;

export function mailLinkBase(): string | null {
  const base = validatedAppBaseUrl();
  if (base === null && !reported) {
    reported = true;
    logger.error(
      'APP_URL is not set or is not a plain https origin: e-mails go out without links'
    );
  }
  return base;
}

/** For tests: the error is logged once per process, and a test may want to see it again */
export function resetMailLinkReport(): void {
  reported = false;
}

/**
 * A link in a mail: the absolute URL of an in-app path when the origin is valid, else `words` (where to go, written
 * out). Never a path alone and never a URL built from a value that failed the origin check.
 */
export function mailLink(path: string, words: string): string {
  const base = mailLinkBase();
  return base === null ? words : `${base}${path}`;
}
