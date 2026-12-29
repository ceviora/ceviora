import { describe, expect, it } from 'vitest';
import {
  NAV,
  isActive,
  isAdminRole,
  visibleNav,
} from '@/app/dashboard/navigation';
import { matches } from '@/app/dashboard/NavigationPalette';
import { readMfaEnabled } from '@/app/dashboard/settings/read';

describe('メニュー', () => {
  it('旧機能の CVE 監視の画面をメニューに出さない', () => {
    const hrefs = NAV.map(item => item.href);
    for (const legacy of [
      '/dashboard/alerts',
      '/dashboard/targets',
      '/dashboard/discovery',
      '/dashboard/crawler-config',
      '/dashboard/news',
      '/dashboard/reports',
      '/dashboard/developer',
    ]) {
      expect(hrefs).not.toContain(legacy);
    }
  });

  it.each([
    [undefined, false],
    [null, false],
    ['', false],
    ['USER', false],
    ['admin', false],
    ['ADMIN', true],
    ['SUPER_ADMIN', true],
  ])('管理は %j に出すか → %s', (role, shown) => {
    expect(isAdminRole(role)).toBe(shown);
    expect(visibleNav(role).some(item => item.key === 'admin')).toBe(shown);
  });

  it('利用者には 5 項目', () => {
    expect(visibleNav('USER').map(item => item.key)).toEqual([
      'overview',
      'inbox',
      'projects',
      'vendors',
      'settings',
    ]);
  });

  it.each([
    ['/dashboard', '/dashboard', true],
    ['/dashboard/projects', '/dashboard', false],
    ['/dashboard/projects/abc', '/dashboard/projects', true],
    ['/dashboard/projectsx', '/dashboard/projects', false],
  ])('isActive(%s, %s) → %s', (pathname, href, expected) => {
    expect(isActive(pathname, href)).toBe(expected);
  });
});

it('管理は狭い画面のタブに出さない（その他に入る）', () => {
  expect(NAV.find(item => item.key === 'admin')?.tab).toBe(false);
  expect(NAV.filter(item => item.tab !== false)).toHaveLength(5);
});

describe('パレットの絞り込み', () => {
  it.each([
    ['プロジェクト', '', true],
    ['プロジェクト', 'プロ', true],
    ['Projects', 'proj', true],
    ['Projects', 'ＰＲＯＪ', true],
    ['Vendors', 'proj', false],
  ])('matches(%s, %s) → %s', (label, query, expected) => {
    expect(matches(label, query)).toBe(expected);
  });
});

describe('設定の応答の読み取り', () => {
  it.each([
    [{ enabled: true }, true],
    [{ enabled: false }, false],
    [{ enabled: 'true' }, null],
    [{}, null],
    [null, null],
  ])('readMfaEnabled(%j) → %j', (body, expected) => {
    expect(readMfaEnabled(body)).toBe(expected);
  });
});
