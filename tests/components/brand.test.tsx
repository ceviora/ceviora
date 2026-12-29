import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BrandLockup } from '@/app/components/brand/BrandLockup';
import { BrandMark } from '@/app/components/brand/BrandMark';
import { Wordmark } from '@/app/components/brand/Wordmark';

describe('brand components', () => {
  it('draws the mark with currentColor and hides it from assistive technology', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
    expect(svg.querySelectorAll('circle, path')).toHaveLength(3);
  });

  it('shows capitals but is read as "Ceviora"', () => {
    const { container } = render(<Wordmark />);
    expect(container.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      'CEVIORA'
    );
    expect(screen.getByText('Ceviora')).toHaveClass('sr-only');
  });

  it('puts the mark and the wordmark together at each size', () => {
    for (const size of ['sm', 'md', 'lg'] as const) {
      const { container, unmount } = render(<BrandLockup size={size} />);
      expect(container.querySelector('svg')).not.toBeNull();
      expect(container.textContent).toContain('CEVIORA');
      expect(container.textContent).toContain('Ceviora');
      unmount();
    }
  });
});
