import { format, type Messages } from '@/app/lib/i18n/messages';

/**
 * A transitive dependency, with the direct dependencies it comes from when they are recorded (ADR-0033 section 2). No
 * name: it comes in only through dependencies that are not checked.
 */
export function transitiveText(
  t: Messages['inbox']['relation'] | Messages['projects']['dependencies'],
  via: { names: string[]; more: boolean } | undefined
): string {
  if (!via) return t.transitive;
  if (via.names.length === 0) return t.viaUnchecked;
  return format(via.more ? t.viaMore : t.via, {
    names: via.names.join(t.separator),
  });
}
