'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { restoreFocus, useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { BTN, BTN_PRIMARY, PANEL } from '../_shared/ui';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { useLoad } from '../useLoad';
import { adminApi, type AdminApi } from './api';
import Gate from './Gate';
import VendorForm from './VendorForm';
import type { AdminVendor } from './model';

type Editing = { vendor: AdminVendor | null } | null;

export default function VendorsAdmin({ api = adminApi }: { api?: AdminApi }) {
  return (
    <Gate access="super">
      <VendorsAdminBody api={api} />
    </Gate>
  );
}

function VendorsAdminBody({ api }: { api: AdminApi }) {
  const { m, locale } = useI18n();
  const t = m.admin.vendors;
  const load = useLoad(signal => api.listVendors(signal));
  // An extra: when it cannot be read, the screen just offers nothing to add
  const builtin = useLoad(
    async signal =>
      (await api.listMissingBuiltin?.(signal)) ?? {
        ok: true as const,
        status: 200,
        data: { missing: [], similar: [] },
      }
  );
  const plan = builtin.state === 'ready' ? builtin.data : null;
  const names = plan?.missing ?? [];
  const similar = plan?.similar ?? [];
  const separator = locale === 'ja' ? '、' : ', ';
  const missing = names.length;
  const adding = useBusyAction();
  const [addFailed, setAddFailed] = useState(false);
  const addBuiltin = async () => {
    setAddFailed(false);
    setSaved('');
    const result = await api.addBuiltinVendors?.();
    if (!result?.ok) return setAddFailed(true);
    closeForm(format(t.builtinAdded, { n: result.data }));
    load.reload();
    builtin.reload();
  };
  const [editing, setEditing] = useState<Editing>(null);
  const [saved, setSaved] = useState('');
  const ids = useId();
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [statusTick, setStatusTick] = useState(0);

  const open = (vendor: AdminVendor | null) => {
    setSaved('');
    setEditing({ vendor });
  };
  // The form that had the focus is gone: the saved message takes it (a screen reader reads it, the next Tab goes on)
  const closeForm = (message: string) => {
    setEditing(null);
    setSaved(message);
    setStatusTick(n => n + 1);
  };
  // After the message is rendered: the status text is display:none while it is empty, so it cannot take the focus before
  useEffect(() => {
    if (statusTick === 0) return;
    statusRef.current?.focus();
    // (nothing was said, as after Cancel: the status text is hidden and cannot hold it: the page heading does)
    if (document.activeElement !== statusRef.current) restoreFocus(null);
  }, [statusTick]);
  const vendors = load.data ?? [];

  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
          <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
        </div>
        {!editing && (
          <button
            type="button"
            className={BTN_PRIMARY}
            onClick={() => open(null)}
          >
            {t.create}
          </button>
        )}
      </header>

      <p
        ref={statusRef}
        role="status"
        tabIndex={-1}
        className="text-sm text-success empty:hidden"
      >
        {saved}
      </p>

      {!editing && missing > 0 && (
        <section
          aria-labelledby={`${ids}-builtin`}
          data-testid="builtin-vendors"
          className={`${PANEL} space-y-2 py-3`}
        >
          <h2 id={`${ids}-builtin`} className="text-sm font-semibold text-fg">
            {format(t.builtinTitle, { n: missing })}
          </h2>
          <p className="max-w-prose text-sm text-fg-muted">{t.builtinHint}</p>
          <details className="max-w-prose text-sm">
            <summary className="min-h-6 cursor-pointer text-fg-muted">
              {t.builtinNames}
            </summary>
            <p className="mt-1 text-fg">{names.join(separator)}</p>
          </details>
          {similar.length > 0 && (
            <p className="max-w-prose text-sm text-fg-muted">
              {format(t.builtinSimilar, { names: similar.join(separator) })}
            </p>
          )}
          <button
            type="button"
            className={BTN}
            {...adding.buttonProps}
            onClick={e => void adding.run(addBuiltin, e)}
          >
            {format(t.builtinAdd, { n: missing })}
          </button>
          {addFailed && (
            <p role="alert" className="text-sm text-danger">
              {t.builtinFailed}
            </p>
          )}
        </section>
      )}

      {editing && (
        <VendorForm
          key={editing.vendor?.id ?? 'new'}
          vendor={editing.vendor}
          api={api}
          onCancel={() => closeForm('')}
          onSaved={name => {
            closeForm(format(t.saved, { name }));
            load.reload();
          }}
        />
      )}

      {load.state === 'loading' && (
        <RowsSkeleton label={t.loading} testId="vendors-admin-loading" />
      )}
      {load.state === 'error' && (
        <LoadError onRetry={load.retry} testId="vendors-admin-error" />
      )}
      {load.state === 'ready' &&
        (vendors.length === 0 ? (
          <p className="text-sm text-fg-muted">{t.empty}</p>
        ) : (
          <ul
            aria-label={t.listLabel}
            className={`${PANEL} divide-y divide-line`}
          >
            {vendors.map(vendor => {
              const broken = [
                vendor.domainsValid ? null : t.invalidDomains,
                vendor.sources === null ? t.invalidSources : null,
                vendor.revokePlaybook === null ? t.invalidPlaybook : null,
              ].filter((v): v is string => v !== null);
              const updated = formatDateTime(vendor.updatedAt, locale);
              return (
                <li
                  key={vendor.id}
                  className="flex flex-wrap items-start gap-3 p-4"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-fg">
                      {vendor.displayName}{' '}
                      <span className="font-mono text-fg-muted">
                        {vendor.slug}
                      </span>
                    </p>
                    <p className="mt-0.5 break-words text-sm text-fg-muted">
                      {format(t.domainsSummary, {
                        domains: vendor.domains.join(', '),
                      })}
                    </p>
                    {updated && (
                      <p className="text-sm text-fg-muted">
                        {format(t.updatedAt, { time: updated })}
                      </p>
                    )}
                    {broken.length > 0 && (
                      <p className="mt-1 text-sm text-warning">
                        {format(t.invalidStored, {
                          fields: broken.join(' / '),
                        })}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className={BTN}
                    onClick={() => open(vendor)}
                  >
                    {t.edit}
                    <span className="sr-only">
                      {format(t.editSr, { name: vendor.displayName })}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ))}
    </>
  );
}
