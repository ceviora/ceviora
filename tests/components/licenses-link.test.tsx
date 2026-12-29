import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/app/dashboard/settings/page';
import {
  LICENSES_FILENAME,
  licensesGenerated,
  licensesPath,
  readLicenses,
} from '@/app/lib/licenses/file';
import { getMessages } from '@/app/lib/i18n/messages';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: 'a', email: 'a@example.com', role: 'USER' },
  }),
}));

describe('オープンソースのライセンスへのリンク', () => {
  it('設定の画面に /dashboard/licenses へのリンクを出す（ja / en）', () => {
    for (const locale of ['ja', 'en'] as const) {
      const { unmount } = render(<SettingsPage />, {
        wrapper: i18nWrapper(locale),
      });
      const link = screen.getByRole('link', {
        name: getMessages(locale).settings.licenses,
      });
      expect(link.getAttribute('href')).toBe('/dashboard/licenses');
      unmount();
    }
  });

  it('ja と en の文言がどちらにもある', () => {
    for (const locale of ['ja', 'en'] as const) {
      const m = getMessages(locale).settings;
      expect(m.licenses).not.toBe('');
      expect(m.licensesMissing).not.toBe('');
    }
  });
});

describe('生成したファイルの場所', () => {
  it('認証なしで配られる public/ ではなく dist/ に置く', () => {
    const path = licensesPath('/app');
    expect(path).toBe(join('/app', 'dist', LICENSES_FILENAME));
    expect(path).not.toContain('public');
  });

  it('生成済みなら読める、無ければ false / null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lic-'));
    const file = join(dir, LICENSES_FILENAME);
    try {
      expect(await licensesGenerated(file)).toBe(false);
      expect(await readLicenses(file)).toBeNull();
      writeFileSync(file, 'x');
      expect(await licensesGenerated(file)).toBe(true);
      expect(await readLicenses(file)).toBe('x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
