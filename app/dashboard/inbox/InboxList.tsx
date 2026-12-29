'use client';

import { useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  ArchiveBoxXMarkIcon,
  BuildingOffice2Icon,
  CubeIcon,
  ExclamationTriangleIcon,
  ShieldExclamationIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/24/outline';
import { useDemoMode } from '@/app/lib/demo-mode-context';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import {
  useBusyAction,
  type BusyAction,
  type PressSource,
} from '@/app/lib/a11y/busy-action';
import { formatDateTime } from '@/app/lib/i18n/format';
import {
  isCovered,
  type ProjectCoverage,
} from '@/app/lib/supply-chain/coverage';
import { BTN } from '../_shared/ui';
import { CoverageText } from '../_shared/coverage-text';
import { transitiveText } from '../_shared/relation-text';
import type { GroupedItem } from './grouping';
import {
  failureText,
  isOk,
  kindText,
  type ActionOutcome,
} from '../_shared/action-outcome';
import { linkHref } from '../vendors/model';
import { githubHref } from '../projects/workflow-model';
import { ruleTranslation } from '../workflow-rule-copy';
import type { FindingAckResult } from './api';
import {
  advisoryHref,
  canAcknowledgeFinding,
  category,
  findingAdvisories,
  findingTodoKey,
  isDone,
  type Category,
  type FindingItem,
  type InboxItem,
  headSeverity,
  shownSeverity,
} from './model';

export const BADGE: Record<Category, string> = {
  malicious: 'border-danger text-danger',
  vendorConfirmed: 'border-danger text-danger',
  // The severity badge beside them carries how urgent they are (its own hues): the kind stays neutral
  vulnerable: 'border-line text-fg-muted',
  workflow: 'border-line text-fg-muted',
  vendorSuspected: 'border-line text-fg-muted',
  withdrawn: 'border-line text-fg-muted',
};

export const ICON: Record<Category, typeof CubeIcon> = {
  malicious: ShieldExclamationIcon,
  vendorConfirmed: BuildingOffice2Icon,
  vulnerable: CubeIcon,
  workflow: WrenchScrewdriverIcon,
  vendorSuspected: BuildingOffice2Icon,
  withdrawn: ArchiveBoxXMarkIcon,
};

type Heading = 'h2' | 'h3';
/** One acknowledge at a time for the whole list; `act` answers the failure text (null: it worked) */
type Busy = {
  busy: boolean;
  buttonProps: BusyAction['buttonProps'];
  run: (act: () => Promise<string | null>, source: PressSource) => void;
};

const LINK = 'text-sm text-link underline underline-offset-2';

/**
 * The inbox items as cards: what happened, where, and what to do. Acknowledging is offered for vendor incidents with an
 * open notice and for malicious findings (`onAcknowledge*`). `headingLevel`: h2 right under the page title, h3 under a section.
 */
export function InboxList({
  items,
  teamId,
  onAcknowledge,
  onAcknowledgeFinding,
  headingLevel = 'h3',
  projectLinks = true,
  coverage,
  more = false,
}: {
  items: GroupedItem[];
  /** More pages are left: a group may have more projects than were read */
  more?: boolean;
  /** Per project id: a finding of a project that is not being checked says so (fixing it does not clear it) */
  coverage?: ReadonlyMap<string, ProjectCoverage>;
  teamId: string | null;
  onAcknowledge?: (noticeId: string) => Promise<ActionOutcome>;
  onAcknowledgeFinding?: (findingId: string) => Promise<FindingAckResult>;
  headingLevel?: Heading;
  /** False on a project's own screen: "Open the project" would lead to the same page. */
  projectLinks?: boolean;
}) {
  const { m, locale } = useI18n();
  const demo = useDemoMode();
  const t = m.inbox;
  const [error, setError] = useState<string | null>(null);
  // An acknowledged item can leave the list, and with it the button that had the focus: the list takes it then
  const listRef = useRef<HTMLUListElement>(null);
  const action = useBusyAction({ fallbackRef: listRef });

  const busy: Busy = {
    busy: action.busy,
    buttonProps: action.buttonProps,
    run: (act, source) => {
      void action.run(async () => {
        setError(null);
        setError(await act());
      }, source);
    },
  };

  return (
    <>
      {/* The failure is announced by the alert inside; the wrapper is a stable region that does not announce twice */}
      <div role="status" aria-live="off">
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
      <ul
        ref={listRef}
        tabIndex={-1}
        className="divide-y divide-line border-y border-line focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        data-testid="inbox-list"
      >
        {items.map(item => {
          const c = category(item);
          const Icon = ICON[c];
          const done = isDone(item);
          const when = formatDateTime(item.at, locale) ?? '';
          return (
            <li key={item.key}>
              <article
                aria-labelledby={headingId(item)}
                data-testid="inbox-item"
                data-kind={c}
                className="space-y-2 py-3"
              >
                <header className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium ${BADGE[c]}`}
                  >
                    <Icon className="size-3.5" aria-hidden="true" />
                    {t.kind[c]}
                  </span>
                  {item.kind === 'finding' && c === 'vulnerable' && (
                    <SeverityBadge rank={headSeverity(item.finding)} />
                  )}
                  {item.kind === 'workflow' && (
                    <WorkflowSeverityBadge severity={item.workflow.severity} />
                  )}
                  {done && (
                    <span className="text-xs text-fg-muted">{t.done}</span>
                  )}
                  <time dateTime={item.at} className="text-sm text-fg-muted">
                    {item.kind === 'incident'
                      ? when
                      : format(t.openedAt, { date: when })}
                  </time>
                </header>
                {item.kind === 'workflow' ? (
                  <WorkflowBody item={item} heading={headingLevel} />
                ) : item.kind === 'finding' ? (
                  <FindingBody
                    item={item}
                    heading={headingLevel}
                    busy={busy}
                    onAcknowledge={onAcknowledgeFinding}
                    projectLink={projectLinks}
                    coverage={coverage}
                    more={more}
                  />
                ) : (
                  <IncidentBody
                    item={item}
                    heading={headingLevel}
                    teamId={teamId}
                    busy={busy}
                    onAcknowledge={onAcknowledge}
                  />
                )}
              </article>
            </li>
          );
        })}
      </ul>
      {!demo && items.some(hasAdvisorySummary) && (
        <p
          className="break-words text-xs text-fg-muted"
          data-testid="advisory-attribution"
        >
          {t.advisoryAttribution}
        </p>
      )}
      {items.some(hasCvssScore) && (
        <p
          className="break-words text-xs text-fg-muted"
          data-testid="cvss-note"
        >
          {t.cvssNote}{' '}
          <span lang={locale === 'en' ? undefined : 'en'}>
            {t.cvssAttribution}
          </span>
        </p>
      )}
    </>
  );
}

/**
 * Whether an item shows OSV advisory data: a summary, or a known severity or a score taken from the record (then the
 * list carries the attribution, ADR-0032 Legal). "Unknown" is not data of the record.
 */
function hasAdvisorySummary(item: InboxItem): boolean {
  if (item.kind !== 'finding') return false;
  const f = item.finding;
  const fromRecord = (a: {
    summary: string | null;
    isMalicious?: boolean;
    severity?: number | null;
    cvss?: unknown[];
  }) =>
    Boolean(a.summary) ||
    (!a.isMalicious &&
      (shownSeverity(a.severity) !== null || (a.cvss?.length ?? 0) > 0));
  return (
    Boolean(f.advisory.summary) ||
    findingAdvisories(f).advisories.some(fromRecord)
  );
}

/**
 * The advisories of an item whose severity and scores are shown (`SeverityDetail`): every listed one that is neither
 * malicious nor withdrawn when the version has several, the one advisory of a vulnerable version otherwise.
 */
function detailedAdvisories(item: InboxItem) {
  if (item.kind !== 'finding') return [];
  const { advisories, count } = findingAdvisories(item.finding);
  if (count > 1) return advisories.filter(a => !a.isMalicious && !a.withdrawn);
  return category(item) === 'vulnerable' ? advisories.slice(0, 1) : [];
}

/** Whether an item shows a CVSS score (then the list carries the note on the scores and FIRST's attribution, once). */
function hasCvssScore(item: InboxItem): boolean {
  return detailedAdvisories(item).some(a => (a.cvss?.length ?? 0) > 0);
}

/** The rank of a workflow finding's severity on the scale of the advisory severity (one scale, one look). */
export const WORKFLOW_RANK = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
} as const;

/**
 * Critical is filled and has an icon, High and Moderate have their own severity hues (not the warning hue of the kind
 * badge beside them), Low and unknown are muted: told apart by shape and hue, and always by the words.
 */
const SEVERITY_BADGE: Record<1 | 2 | 3 | 4 | 'unknown', string> = {
  4: 'border-danger-solid bg-danger-solid text-danger-on',
  3: 'border-sev-high text-sev-high',
  2: 'border-sev-medium text-sev-medium',
  1: 'border-line text-fg-muted',
  unknown: 'border-line text-fg-muted',
};

/** The severity of a vulnerable version in the header: the head advisory's (the most severe one of the version). */
export function SeverityBadge({ rank }: { rank: number | null | undefined }) {
  const { m } = useI18n();
  const t = m.inbox;
  const shown = shownSeverity(rank);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium ${SEVERITY_BADGE[shown ?? 'unknown']}`}
      data-testid="severity-badge"
      data-severity={shown ?? 'unknown'}
    >
      {shown === 4 && (
        <ExclamationTriangleIcon className="size-3.5" aria-hidden="true" />
      )}
      {format(t.severityBadge, { severity: t.severity[shown ?? 'unknown'] })}
    </span>
  );
}

/**
 * A workflow finding's severity, drawn like the advisory severity of the same rank (one scale, one look, the inbox
 * words): one badge "Severity: High", as `SeverityBadge` draws it. The word sits in its own `[data-severity]` span
 * (with the rank's colour and Critical's icon), so the tests of #484 that read that span keep reading the word only.
 * The `[data-severity]` span is `display: contents` (it draws no box: of its classes only the inherited text colour
 * shows; the tests of #484 read them there, PDA-25). So the label, its space and the word are next to each other and
 * make one text item of the frame, "Severity: High", with the space of the text (not the gap) between them: the same
 * width and the same copied text as the advisory badge (CRO-2 of #485, CRO-1). Critical's icon comes after the word in
 * the DOM, so it does not split that text, and `-order-1` draws it at the left edge with the gap after it, like the
 * advisory badge's (PDA-23). It stays in that span for the tests of #484, and it is aria-hidden, so the reading order is
 * the text "Severity: Critical".
 */
export function WorkflowSeverityBadge({
  severity,
}: {
  severity: keyof typeof WORKFLOW_RANK;
}) {
  const { m } = useI18n();
  const rank = WORKFLOW_RANK[severity];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium ${SEVERITY_BADGE[rank]}`}
    >
      {`${m.inbox.severity.label}: `}
      <span
        data-severity={severity}
        className={`contents ${SEVERITY_BADGE[rank]}`}
      >
        {m.inbox.workflowSeverity[severity]}
        {rank === 4 && (
          <ExclamationTriangleIcon
            className="-order-1 size-3.5"
            aria-hidden="true"
          />
        )}
      </span>
    </span>
  );
}

/** One advisory's severity, where it comes from, and its CVSS scores with version and vector (4.0 as CVSS-B). */
function SeverityDetail({
  advisory,
}: {
  advisory: NonNullable<FindingItem['advisories']>[number] | undefined;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  if (!advisory) return null;
  const shown = shownSeverity(advisory.severity);
  const source =
    shown !== null && advisory.severitySource
      ? t.severitySource[advisory.severitySource]
      : null;
  const cvss = advisory.cvss ?? [];
  return (
    <span className="block text-sm text-fg-muted" data-testid="severity-detail">
      {t.severity.label}:{' '}
      {source
        ? format(t.severityWithSource, {
            severity: t.severity[shown ?? 'unknown'],
            source,
          })
        : t.severity[shown ?? 'unknown']}
      {cvss.map(e => (
        <span key={e.version} className="block break-words">
          {format(t.cvssScore, {
            name:
              e.version === '4.0'
                ? t.cvssNameV4
                : format(t.cvssName, { version: e.version }),
            score: e.baseScore.toFixed(1),
          })}{' '}
          <code className="break-all font-mono text-xs">{e.vector}</code>
        </span>
      ))}
    </span>
  );
}

const headingId = (item: InboxItem) => `inbox-${item.key.replace(':', '-')}`;

function Title({
  as: Tag,
  item,
  mono = false,
  children,
}: {
  as: Heading;
  item: InboxItem;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tag
      id={headingId(item)}
      className={`text-sm font-semibold text-fg ${mono ? 'break-all font-mono' : 'break-words'}`}
    >
      {children}
    </Tag>
  );
}

function WorkflowBody({
  item,
  heading,
}: {
  item: Extract<InboxItem, { kind: 'workflow' }>;
  heading: Heading;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  const w = item.workflow;
  const href = githubHref(w.href);
  const place = `${w.path}${w.line !== null ? `:${w.line}` : ''}`;
  // The translation first, the CLI's English original after it (kept, marked lang="en")
  const ja = ruleTranslation(m, w.rule, w);
  return (
    <>
      <Title as={heading} item={item}>
        {ja.title && <span>{ja.title} </span>}
        <span
          lang="en"
          className={ja.title ? 'text-xs font-normal text-fg-muted' : undefined}
        >
          {format(t.workflowRule, { title: w.title })}
        </span>
      </Title>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-muted">
        <span>{format(t.inProject, { project: w.project.name })}</span>
        <span>{format(t.workflowIn, { repo: w.repository })}</span>
      </p>
      <p className="break-all font-mono text-xs text-fg-muted">{place}</p>
      {w.fix && (
        <p className="max-w-prose text-sm text-fg">
          <span className="font-medium">{t.workflowFixTitle}: </span>
          {ja.fix && <span>{ja.fix}</span>}
          <span
            lang="en"
            className={
              ja.fix ? 'mt-0.5 block text-xs text-fg-muted' : undefined
            }
          >
            {w.fix}
          </span>
        </p>
      )}
      {w.lineMayShift && <p className="text-sm text-fg">{t.workflowShift}</p>}
      <p className="text-sm text-fg-muted">{t.workflowHint}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Link
          href={`/dashboard/projects/${encodeURIComponent(w.project.id)}`}
          className={LINK}
        >
          {t.openProject}
        </Link>
        {href && (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={LINK}
          >
            {t.workflowOpenGithub}
            <span className="sr-only">
              {format(t.workflowOpenGithubSr, { path: place })}
            </span>
          </a>
        )}
      </div>
    </>
  );
}

/**
 * A link to the advisory's page on osv.dev (new tab, with the screen-reader hint), or `fallback` when the id is not one
 * an OSV id can be (the id comes from mirrored data, so it is checked before it becomes part of a URL).
 */
function AdvisoryLink({
  id,
  text,
  fallback = null,
}: {
  id: string;
  text: string;
  fallback?: ReactNode;
}) {
  const { m } = useI18n();
  const demo = useDemoMode();
  const href = advisoryHref(id);
  // the demo's advisories are invented: osv.dev has no page for them (a production install is not changed)
  if (demo || !href || !linkHref(href)) return <>{fallback}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>
      {text}
      <span className="sr-only">{m.inbox.newTab}</span>
    </a>
  );
}

const ADVISORIES_SHOWN = 3;

/** The advisories of one version: the first few, the rest behind a disclosure (each a link to osv.dev). */
function AdvisoryList({
  advisories,
  count,
}: {
  advisories: NonNullable<FindingItem['advisories']>;
  count: number;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  const entry = (a: (typeof advisories)[number]) => (
    <li key={a.id} className="break-words text-sm text-fg">
      <AdvisoryLink
        id={a.id}
        text={a.id}
        fallback={<span className="font-mono">{a.id}</span>}
      />
      {a.summary ? ` ${a.summary}` : ''}
      {!a.isMalicious && !a.withdrawn && <SeverityDetail advisory={a} />}
    </li>
  );
  const rest = advisories.slice(ADVISORIES_SHOWN);
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium text-fg">
        {format(t.advisoryCount, { count: String(count) })}
      </p>
      <ul className="list-disc space-y-0.5 pl-5">
        {advisories.slice(0, ADVISORIES_SHOWN).map(entry)}
      </ul>
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-fg-muted">
            {format(t.advisoriesMore, { count: String(rest.length) })}
          </summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">{rest.map(entry)}</ul>
        </details>
      )}
      {count > advisories.length && (
        <p className="text-sm text-fg-muted">
          {format(t.advisoriesOmitted, {
            count: String(count - advisories.length),
          })}
        </p>
      )}
    </div>
  );
}

/** How the version came into the project (ADR-0033): said only when it is known to be there. */
function Relation({ finding }: { finding: FindingItem }) {
  const { m } = useI18n();
  const t = m.inbox.relation;
  const dependency = finding.dependency;
  return dependency ? (
    <span data-testid="finding-relation" className="break-words">
      {dependency.relation === 'transitive'
        ? transitiveText(t, dependency.via)
        : t[dependency.relation]}
    </span>
  ) : null;
}

/** The warning of a project that is not being checked, without the time (the project screen has it). */
function Uncovered({ coverage }: { coverage: ProjectCoverage | undefined }) {
  return coverage && !isCovered(coverage) ? (
    <CoverageText coverage={coverage} withTime={false} />
  ) : null;
}

function FindingBody({
  item,
  heading,
  busy,
  onAcknowledge,
  projectLink,
  coverage,
  more,
}: {
  item: Extract<GroupedItem, { kind: 'finding' }>;
  coverage: ReadonlyMap<string, ProjectCoverage> | undefined;
  more: boolean;
  heading: Heading;
  busy: Busy;
  onAcknowledge?:
    ((findingId: string) => Promise<FindingAckResult>) | undefined;
  projectLink: boolean;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  const f = item.finding;
  const { advisories, count } = findingAdvisories(f);
  const many = count > 1;
  const todo = t[findingTodoKey(item)];
  return (
    <>
      <Title as={heading} item={item} mono>
        {format(t.findingTitle, { name: f.name, version: f.version })}
      </Title>
      {item.also ? (
        <div className="text-sm text-fg-muted" data-testid="inbox-projects">
          <p>
            {format(more ? t.inProjectsMore : t.inProjects, {
              count: String(item.also.length + 1),
            })}
            {' · '}
            {f.ecosystem}
          </p>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {[f, ...item.also].map(o => (
              <li
                key={o.id}
                className="inline-flex flex-wrap items-center gap-x-2"
              >
                <Link
                  href={`/dashboard/projects/${encodeURIComponent(o.project.id)}`}
                  className={`${LINK} inline-flex min-h-6 items-center break-all`}
                >
                  {o.project.name}
                </Link>
                <Relation finding={o} />
                <Uncovered coverage={coverage?.get(o.project.id)} />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-fg-muted">
          <span>
            {format(t.inProject, { project: f.project.name })}
            {' · '}
            {f.ecosystem}
          </span>
          <Relation finding={f} />
          <Uncovered coverage={coverage?.get(f.project.id)} />
        </p>
      )}
      {!many && f.advisory.summary && (
        <p className="break-words text-sm text-fg">{f.advisory.summary}</p>
      )}
      {!many && category(item) === 'vulnerable' && (
        <SeverityDetail advisory={advisories[0]} />
      )}
      {many && <AdvisoryList advisories={advisories} count={count} />}
      {!isDone(item) && (
        <p className="text-sm text-fg">
          <span className="font-medium">{t.todo}: </span>
          {todo}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {projectLink && !item.also && (
          <Link
            href={`/dashboard/projects/${encodeURIComponent(f.project.id)}`}
            className={LINK}
          >
            {t.openProject}
          </Link>
        )}
        {!many && (
          <AdvisoryLink
            id={f.advisory.id}
            text={format(t.advisory, { id: f.advisory.id })}
          />
        )}
        {onAcknowledge && canAcknowledgeFinding(f) && (
          <button
            type="button"
            className={BTN}
            {...busy.buttonProps}
            onClick={e =>
              busy.run(async () => {
                const result = await onAcknowledge(f.id);
                if (result === 'ok') return null;
                if (result === 'still-installed') return t.stillInstalled;
                return kindText(
                  result === 'failed' ? 'other' : result,
                  t.acknowledgeFailed,
                  m.vendors.actionErrors
                );
              }, e)
            }
          >
            {t.acknowledge}
            <span className="sr-only">
              {format(t.acknowledgeSr, {
                title: format(t.findingTitle, {
                  name: f.name,
                  version: f.version,
                }),
              })}
            </span>
          </button>
        )}
      </div>
    </>
  );
}

function IncidentBody({
  item,
  heading,
  teamId,
  busy,
  onAcknowledge,
}: {
  item: Extract<InboxItem, { kind: 'incident' }>;
  heading: Heading;
  teamId: string | null;
  busy: Busy;
  onAcknowledge?: ((noticeId: string) => Promise<ActionOutcome>) | undefined;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  const incident = item.incident;
  const done = isDone(item);
  const notice = incident.notice;
  return (
    <>
      <Title as={heading} item={item}>
        {incident.title}
      </Title>
      <p className="text-sm text-fg-muted">{incident.vendor.displayName}</p>
      {!done && (
        <p className="text-sm text-fg">
          <span className="font-medium">{t.todo}: </span>
          {format(
            incident.confidence === 'suspected'
              ? t.todoVendorSuspected
              : incident.vendor.revokePlaybook.length > 0
                ? t.todoVendor
                : t.todoVendorNoPlaybook,
            { vendor: incident.vendor.displayName }
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {teamId && (
          <Link
            href={`/dashboard/vendors?team=${encodeURIComponent(teamId)}&incident=${encodeURIComponent(incident.id)}`}
            className={LINK}
          >
            {t.openVendor}
          </Link>
        )}
        {!done && notice && onAcknowledge && (
          <button
            type="button"
            className={BTN}
            {...busy.buttonProps}
            onClick={e =>
              busy.run(async () => {
                const outcome = await onAcknowledge(notice.id);
                return isOk(outcome)
                  ? null
                  : failureText(
                      outcome,
                      t.acknowledgeFailed,
                      m.vendors.actionErrors
                    );
              }, e)
            }
          >
            {t.acknowledge}
            <span className="sr-only">
              {format(t.acknowledgeSr, { title: incident.title })}
            </span>
          </button>
        )}
      </div>
    </>
  );
}
