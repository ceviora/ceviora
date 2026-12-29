/**
 * CRO-2 and PDA-23 of #485: the workflow severity badge reads "Severity: Critical" with the space, like the advisory
 * badge, and Critical's icon is drawn at the left edge of the frame (the `[data-severity]` span is `display: contents`
 * and the icon is ordered first), while it stays in that span for the tests of #484.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { WorkflowSeverityBadge } from '@/app/dashboard/inbox/InboxList';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
}));

afterEach(cleanup);

describe('the workflow severity badge, like the advisory badge', () => {
  it("draws Critical's icon first in the frame, and keeps it in the severity span", () => {
    const { container } = render(
      <WorkflowSeverityBadge severity="critical" />,
      {
        wrapper: i18nWrapper('en'),
      }
    );
    const frame = container.firstElementChild as HTMLElement;
    const word = frame.querySelector(
      '[data-severity="critical"]'
    ) as HTMLElement;
    const icon = word.querySelector('svg')!;
    expect(word.className.split(/\s+/)).toContain('contents');
    expect(icon.getAttribute('class')).toContain('-order-1');
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(frame.textContent).toBe('Severity: Critical');
  });

  it('puts the icon after the word in the DOM, so the label and the word stay one text item of the frame (CRO-1)', () => {
    const { container } = render(
      <WorkflowSeverityBadge severity="critical" />,
      {
        wrapper: i18nWrapper('ja'),
      }
    );
    const word = container.querySelector('[data-severity="critical"]')!;
    // The nodes of the frame in DOM order, with nothing between the two texts: a browser joins them into one flex item
    const nodes = Array.from(container.firstElementChild!.childNodes).flatMap(
      n => (n === word ? Array.from(word.childNodes) : [n])
    );
    expect(nodes.map(n => n.nodeName.toLowerCase())).toEqual([
      '#text',
      '#text',
      'svg',
    ]);
    expect(nodes.map(n => n.textContent).join('')).toBe('深刻度: 重大');
  });

  it('keeps the space after the colon in the text, "深刻度: 高" (no icon below Critical)', () => {
    const { container } = render(<WorkflowSeverityBadge severity="high" />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(container.textContent).toBe('深刻度: 高');
    expect(container.querySelector('svg')).toBeNull();
  });
});
