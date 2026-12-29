import { pageMetadata } from '@/app/lib/i18n/page-metadata';
import AccountContent from './AccountContent';

export const generateMetadata = () => pageMetadata('/dashboard/settings');

export default function SettingsPage() {
  return <AccountContent />;
}
