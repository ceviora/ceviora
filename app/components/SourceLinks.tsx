import { Fragment } from 'react';
import { linkHref } from '@/app/dashboard/vendors/model';

/** An https URL in a sentence, without the bracket, the quotation mark or the punctuation after it (Latin or Japanese). */
const URL_IN_TEXT =
  /(https:\/\/[^\s()（）「」『』【】、。；！？;,"'<>]*[^\s()（）「」『』【】、。；！？;,"'<>.:!?])/;

/**
 * A fixed sentence with its https URLs as links (the attribution of the advisory data). The text stays exactly the one
 * given: the licences ask for these words and URLs, and they are read the same in a mail. They open in the same tab, so no
 * "(new tab)" is added to it.
 */
export function SourceLinks({ text }: { text: string }) {
  return (
    <>
      {text.split(URL_IN_TEXT).map((part, i) => {
        const href = URL_IN_TEXT.test(part) ? linkHref(part) : null;
        return href ? (
          <a
            key={i}
            href={href}
            rel="noreferrer"
            className="break-all text-link underline underline-offset-2"
          >
            {part}
          </a>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        );
      })}
    </>
  );
}
