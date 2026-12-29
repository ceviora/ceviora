'use client';

import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { NotificationsCard } from '../NotificationsCard';

/** 通知の宛先（メール・Slack・Webhook）。設定のナビの 1 項目で、ページはこのカード 1 枚。 */
export default function NotificationsSettingsPage() {
  const { m } = useI18n();
  return (
    <div className="space-y-6 px-4 py-4 lg:px-6 lg:py-6">
      <h1 className="text-xl font-semibold text-fg">
        {m.settings.navNotifications}
      </h1>
      <div data-testid="settings-content" className="min-w-0 max-w-3xl">
        <NotificationsCard />
      </div>
    </div>
  );
}
