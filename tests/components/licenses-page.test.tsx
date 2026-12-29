import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getMessages } from '@/app/lib/i18n/messages';

const licensesGenerated = vi.fn();
vi.mock('@/app/lib/licenses/file', () => ({ licensesGenerated }));
vi.mock('@/app/lib/i18n/server', () => ({
  getServerMessages: async () => ({ locale: 'ja', m: getMessages('ja') }),
}));

const show = async () => {
  const { default: Page } = await import('@/app/dashboard/licenses/page');
  render(await Page());
};

beforeEach(() => licensesGenerated.mockReset());

describe('/dashboard/licenses', () => {
  it('生成済みなら認証付きの /api/licenses へのダウンロードリンクを出す', async () => {
    licensesGenerated.mockResolvedValue(true);
    await show();
    const link = screen.getByRole('link', {
      name: getMessages('ja').settings.licensesOpen,
    });
    expect(link.getAttribute('href')).toBe('/api/licenses');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('未生成なら「build のときに作られます」を出し、リンクは出さない', async () => {
    licensesGenerated.mockResolvedValue(false);
    await show();
    expect(screen.getByRole('status').textContent).toContain('ビルド');
    expect(screen.queryByRole('link')).toBeNull();
  });
});
