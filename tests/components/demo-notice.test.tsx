/**
 * The sample-data demo says "this is a demo" where a production install warns that jobs are off, and only the demo does.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoppedNotice } from '@/app/dashboard/StoppedNotice';
import { DemoModeProvider } from '@/app/lib/demo-mode-context';
import { DEMO_MODE_ENV, isDemoMode } from '@/app/lib/demo-mode';
import { I18nProvider } from '@/app/lib/i18n/I18nProvider';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const OFF = { noticesOff: true, vendorWatchOff: true };

function show(locale: 'en' | 'ja', demo: boolean | undefined) {
  const notice = <StoppedNotice data={OFF} />;
  render(
    <I18nProvider initialLocale={locale}>
      {demo === undefined ? (
        notice
      ) : (
        <DemoModeProvider enabled={demo}>{notice}</DemoModeProvider>
      )}
    </I18nProvider>
  );
}

describe('the demo notice', () => {
  it('replaces the warning in the demo, in English and in Japanese', () => {
    show('en', true);
    expect(screen.getByTestId('demo-notice').textContent).toContain(
      'demo with sample data'
    );
    expect(screen.getByTestId('demo-notice').textContent).toContain(
      './ceviora setup'
    );
    expect(screen.queryByTestId('stopped-notice')).toBeNull();
    cleanup();
    show('ja', true);
    expect(screen.getByTestId('demo-notice').textContent).toContain(
      'サンプルデータのデモ'
    );
    expect(screen.queryByTestId('stopped-notice')).toBeNull();
  });

  it('is not the warning colour', () => {
    show('en', true);
    expect(screen.getByTestId('demo-notice').className).not.toMatch(/warning/);
  });

  it('leaves the warning alone when this is not the demo (provider off, or none at all)', () => {
    show('en', false);
    expect(screen.getByTestId('stopped-notice')).toBeTruthy();
    expect(screen.queryByTestId('demo-notice')).toBeNull();
    cleanup();
    show('ja', undefined);
    expect(screen.getByTestId('stopped-notice')).toBeTruthy();
    expect(screen.queryByTestId('demo-notice')).toBeNull();
  });
});

describe('isDemoMode', () => {
  it('is on only for the exact value', () => {
    expect(isDemoMode({ [DEMO_MODE_ENV]: 'sample-data-demo' })).toBe(true);
    for (const v of [
      undefined,
      '',
      'true',
      '1',
      'Sample-Data-Demo',
      ' sample-data-demo',
      'sample-data-demo ',
      'on',
    ])
      expect(isDemoMode({ [DEMO_MODE_ENV]: v })).toBe(false);
    expect(isDemoMode({})).toBe(false);
  });

  it('is set by the demo compose file and by no other file, so production keeps its warning', () => {
    const read = (f: string) =>
      readFileSync(join(__dirname, '..', '..', f), 'utf8');
    expect(read('docker-compose.demo.yml')).toContain(
      "CEVIORA_DEMO_MODE: 'sample-data-demo'"
    );
    for (const f of [
      'docker-compose.yml',
      'docker-compose.dev.yml',
      'docker-compose.pilot.yml',
      '.env.example',
      'Dockerfile',
    ])
      expect(read(f)).not.toContain('CEVIORA_DEMO_MODE');
  });
});
