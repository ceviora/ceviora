import { getServerMessages } from '@/app/lib/i18n/server';
import { licensesGenerated } from '@/app/lib/licenses/file';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/licenses');

// dev では build の前に生成されていないことがあるため、リクエストのたびに確かめる
export const dynamic = 'force-dynamic';

export default async function LicensesPage() {
  const { m } = await getServerMessages();
  const generated = await licensesGenerated();

  return (
    <div className="max-w-3xl space-y-4 p-6">
      <h1 className="text-xl font-semibold text-fg">{m.settings.licenses}</h1>
      <p className="text-sm text-fg-muted">{m.settings.licensesDescription}</p>
      {generated ? (
        <a
          href="/api/licenses"
          download="third-party-licenses.txt"
          className="inline-block text-sm text-fg underline"
        >
          {m.settings.licensesOpen}
        </a>
      ) : (
        <p role="status" className="text-sm text-fg-muted">
          {m.settings.licensesMissing}
        </p>
      )}
    </div>
  );
}
