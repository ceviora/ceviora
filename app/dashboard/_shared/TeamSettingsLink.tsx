import Link from 'next/link';
import { useI18n } from '@/app/lib/i18n/I18nProvider';

/**
 * Where somebody without a team goes next. The team screen says what the reader can do there: create one (an
 * administrator, such as the first user of a deployment) or wait for an invitation.
 */
export function TeamSettingsLink() {
  const { m } = useI18n();
  return (
    <Link
      href="/dashboard/settings/team"
      className="text-link underline underline-offset-2"
    >
      {m.common.openTeamSettings}
    </Link>
  );
}
