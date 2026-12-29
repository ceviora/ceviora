'use client';

import { useEffect, useRef, useState } from 'react';
import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/16/solid';
import { useBusyAction, type PressSource } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { BTN, PANEL } from '../_shared/ui';
import {
  failureText,
  isOk,
  type ActionOutcome,
} from '../_shared/action-outcome';
import { formatDate, linkHref, type IncidentItem } from './model';

export interface IncidentsPanelProps {
  incidents: IncidentItem[];
  /** Resolves true (or `{ ok: true }`) when the notice was acknowledged; a failure may carry its HTTP status */
  onAcknowledge: (noticeId: string) => Promise<ActionOutcome>;
  /** Scroll to this incident and move focus to it, once (a link from a notification). Unknown ids are ignored. */
  focusIncidentId?: string | null;
  /** Breaches are not looked for at some or all of the vendors */
  watchOff?: boolean;
}

/**
 * Incidents of the team's vendors. Every string that comes from outside (title, playbook text) is a text node: React
 * escapes it, and nothing here sets HTML. A URL becomes a link only after it is checked to be https, here and now.
 */
export default function IncidentsPanel({
  incidents,
  onAcknowledge,
  focusIncidentId,
  watchOff = false,
}: IncidentsPanelProps) {
  const { m, locale } = useI18n();
  const t = m.vendors;
  const action = useBusyAction();
  const [failed, setFailed] = useState<{ id: string; text: string } | null>(
    null
  );
  const focused = useRef<string | null>(null);

  useEffect(() => {
    if (!focusIncidentId || focused.current === focusIncidentId) return;
    if (!incidents.some(i => i.id === focusIncidentId)) return;
    const element = document.getElementById(`incident-${focusIncidentId}`);
    if (!element) return;
    focused.current = focusIncidentId;
    element.scrollIntoView?.({ block: 'center' });
    element.focus();
  }, [focusIncidentId, incidents]);

  // The button is replaced by "acknowledged" once it worked: the incident itself takes the focus then (WCAG 2.4.3)
  function acknowledge(noticeId: string, incidentId: string, e: PressSource) {
    void action.run(
      async () => {
        setFailed(null);
        const outcome = await onAcknowledge(noticeId);
        if (!isOk(outcome))
          setFailed({
            id: noticeId,
            text: failureText(outcome, t.acknowledgeFailed, t.actionErrors),
          });
      },
      e,
      () => document.getElementById(`incident-${incidentId}`)
    );
  }

  if (incidents.length === 0)
    return (
      <p
        data-testid="incidents-empty"
        className={`${PANEL} p-4 text-sm text-fg-muted`}
      >
        {watchOff ? t.incidentsNotChecked : t.incidentsEmpty}
      </p>
    );

  return (
    <ul className="space-y-3" data-testid="incidents-list">
      {incidents.map(incident => {
        const href = linkHref(incident.sourceUrl);
        const steps = incident.vendor.revokePlaybook;
        const confirmed = incident.confidence === 'confirmed';
        const headingId = `incident-${incident.id}-title`;
        return (
          <li key={incident.id}>
            <article
              id={`incident-${incident.id}`}
              tabIndex={-1}
              aria-labelledby={headingId}
              className={`${PANEL} space-y-3 p-4 focus:outline-2 focus:outline-focus`}
            >
              <header className="flex flex-wrap items-center gap-2">
                <span
                  title={t.confidence[incident.confidence]}
                  data-testid="incident-confidence"
                  className={
                    confirmed
                      ? 'inline-flex items-center gap-1 rounded border border-danger px-1.5 py-0.5 text-xs font-medium text-danger'
                      : 'inline-flex items-center gap-1 rounded border border-warning px-1.5 py-0.5 text-xs font-medium text-warning'
                  }
                >
                  <ExclamationTriangleIcon
                    className="size-3.5"
                    aria-hidden="true"
                  />
                  {t.confidenceShort[incident.confidence]}
                </span>
                {/* title はキーボードとタッチでは読めないので、同じ説明を読み上げ用に隣へ置く（WCAG 1.3.1）。バッジの中に入れると見える文字の名前が変わる */}
                <span
                  className="sr-only"
                  data-testid="incident-confidence-description"
                >
                  {t.confidence[incident.confidence]}
                </span>
                <span className="text-sm text-fg-muted">
                  {incident.vendor.displayName}
                </span>
                {/* 1970-01-01 is how an item without a readable date is stored (UNDATED, ADR-0024) */}
                {Date.parse(incident.publishedAt) === 0 ? (
                  <span className="text-sm text-fg-muted">{t.dateUnknown}</span>
                ) : (
                  <time
                    dateTime={incident.publishedAt}
                    className="text-sm text-fg-muted"
                  >
                    {formatDate(incident.publishedAt, locale)}
                  </time>
                )}
              </header>
              {!confirmed && (
                <p
                  className="text-sm text-fg-muted"
                  data-testid="incident-suspected-note"
                >
                  {format(t.suspectedNote, {
                    vendor: incident.vendor.displayName,
                  })}
                </p>
              )}

              <h3
                id={headingId}
                className="break-words text-sm font-semibold text-fg"
              >
                {incident.title}
              </h3>

              {href && (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block text-sm text-link underline underline-offset-2"
                >
                  {t.openSource}
                  <span className="sr-only">{t.newTab}</span>
                </a>
              )}

              {steps.length > 0 && (
                <section
                  aria-label={format(t.playbookLabel, {
                    vendor: incident.vendor.displayName,
                  })}
                >
                  <h4 className="text-sm font-medium text-fg">
                    {t.playbookTitle}
                  </h4>
                  <p className="text-sm text-fg-muted">{t.playbookNote}</p>
                  <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm text-fg">
                    {steps.map((step, i) => {
                      const stepHref = linkHref(step.url);
                      return (
                        <li key={i} className="break-words">
                          {locale === 'ja' && step.textJa ? (
                            step.textJa
                          ) : (
                            <span
                              dir="auto"
                              lang={step.textJa ? 'en' : undefined}
                            >
                              {step.text}
                            </span>
                          )}
                          {stepHref && (
                            <>
                              {' '}
                              <a
                                href={stepHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-link underline underline-offset-2"
                              >
                                {t.details}
                                <span className="sr-only">{t.newTab}</span>
                              </a>
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}

              {incident.notice && (
                <div className="flex flex-wrap items-center gap-3">
                  {incident.notice.acknowledgedAt ? (
                    <span
                      data-testid="incident-acknowledged"
                      className="inline-flex items-center gap-1 text-sm text-success"
                    >
                      <CheckCircleIcon className="size-4" aria-hidden="true" />
                      {t.acknowledged}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={BTN}
                      {...action.buttonProps}
                      onClick={e =>
                        acknowledge(incident.notice!.id, incident.id, e)
                      }
                    >
                      {t.acknowledge}
                      <span className="sr-only">
                        {format(t.acknowledgeSr, { title: incident.title })}
                      </span>
                    </button>
                  )}
                  {failed?.id === incident.notice.id && (
                    <span role="alert" className="text-sm text-danger">
                      {failed.text}
                    </span>
                  )}
                </div>
              )}
            </article>
          </li>
        );
      })}
    </ul>
  );
}
