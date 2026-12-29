/**
 * A workflow rule's title and fix on the inbox card and the project panel (tracked TPA-6): a Japanese screen shows the
 * translation and keeps the CLI's English original marked lang="en"; an English screen shows the original once; a
 * rule without a translation shows the original alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { ruleTranslation } from '@/app/dashboard/workflow-rule-copy';
import { getMessages } from '@/app/lib/i18n/messages';
import { RULES } from '../../cli/lib/workflow-rules.mjs';
import workflowRules from '@/app/lib/i18n/messages/workflowRules';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const original = (RULES as Record<string, { title: string; fix: string }>)[
  'unpinned-action'
]!;
const ja = workflowRules.ja.rules['unpinned-action']!;

describe('ruleTranslation', () => {
  it('gives the Japanese text on a Japanese screen', () => {
    expect(
      ruleTranslation(getMessages('ja'), 'unpinned-action', original)
    ).toEqual({ title: ja.title, fix: ja.fix });
  });

  it('gives nothing on an English screen, for an unknown rule, or for a rule without a fix', () => {
    expect(
      ruleTranslation(getMessages('en'), 'unpinned-action', original)
    ).toEqual({ title: null, fix: null });
    expect(
      ruleTranslation(getMessages('ja'), 'no-such-rule', {
        title: 'no-such-rule',
        fix: null,
      })
    ).toEqual({ title: null, fix: null });
    expect(
      ruleTranslation(getMessages('ja'), 'unpinned-action', {
        title: original.title,
        fix: null,
      }).fix
    ).toBeNull();
    // a prototype name is not a rule
    expect(
      ruleTranslation(getMessages('ja'), 'constructor', {
        title: 'constructor',
        fix: 'x',
      })
    ).toEqual({ title: null, fix: null });
  });
});

describe('the screens', () => {
  const SHA = 'd'.repeat(40);

  it('the project panel shows the translation and keeps the English original', async () => {
    const { default: WorkflowPanel } =
      await import('@/app/dashboard/projects/WorkflowPanel');
    const { readProjectWorkflow } =
      await import('@/app/dashboard/projects/workflow-model');
    const body = {
      state: 'ok',
      repository: { fullName: 'octo-org/app' },
      installation: 'active',
      lastScanAt: '2026-11-12T01:00:00.000Z',
      lineMayShift: false,
      truncated: false,
      cliOnly: [],
      findings: [
        {
          id: 'f-1',
          rule: 'unpinned-action',
          title: original.title,
          fix: original.fix,
          severity: 'high',
          path: '.github/workflows/ci.yml',
          job: 'build',
          step: 2,
          line: 14,
          href: `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/ci.yml#L14`,
          openedAt: '2026-11-12T00:00:00.000Z',
        },
      ],
    };
    const api = {
      getWorkflow: vi.fn(async () => ({
        ok: true,
        status: 200,
        data: readProjectWorkflow({ workflow: body }),
      })),
    };
    for (const locale of ['ja', 'en'] as const) {
      const view = render(
        <WorkflowPanel projectId="p-1" api={api as never} />,
        { wrapper: i18nWrapper(locale) }
      );
      const row = await view.findByTestId('workflow-finding');
      const english = [...row.querySelectorAll('[lang="en"]')].map(
        e => e.textContent
      );
      expect(english).toEqual([original.title, original.fix]);
      if (locale === 'ja') {
        expect(row.textContent).toContain(ja.title);
        expect(row.textContent).toContain(ja.fix);
      } else {
        expect(row.textContent).not.toContain(ja.title);
        // the original only once
        expect(row.textContent!.split(original.title)).toHaveLength(2);
      }
      cleanup();
    }
  });

  it('the inbox card shows the translation and keeps the English original', async () => {
    const { InboxList } = await import('@/app/dashboard/inbox/InboxList');
    const { buildInbox } = await import('@/app/dashboard/inbox/model');
    const item = {
      id: 'w-1',
      rule: 'unpinned-action',
      title: original.title,
      fix: original.fix,
      severity: 'high' as const,
      path: '.github/workflows/ci.yml',
      job: 'build',
      step: 1,
      line: 3,
      href: `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/ci.yml#L3`,
      openedAt: '2026-11-12T00:00:00.000Z',
      project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
      repository: 'octo-org/app',
      lineMayShift: false,
    };
    for (const locale of ['ja', 'en'] as const) {
      const view = render(
        <InboxList
          items={buildInbox([], [], { workflow: [item] })}
          teamId="t-1"
        />,
        { wrapper: i18nWrapper(locale) }
      );
      const card = view.getByTestId('inbox-item');
      const english = [...card.querySelectorAll('[lang="en"]')].map(
        e => e.textContent
      );
      expect(english).toEqual([original.title, original.fix]);
      if (locale === 'ja') {
        expect(card.textContent).toContain(ja.title);
        expect(card.textContent).toContain(ja.fix);
      } else {
        expect(card.textContent).not.toContain(ja.title);
      }
      cleanup();
    }
  });
});
