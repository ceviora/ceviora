import { describe, expect, it } from 'vitest';
import {
  advisoryHref,
  buildInbox,
  canAcknowledgeFinding,
  category,
  countInbox,
  type FindingItem,
} from '@/app/dashboard/inbox/model';
import type { IncidentItem } from '@/app/dashboard/vendors/model';

const finding = (id: string, over: Partial<FindingItem> = {}): FindingItem => ({
  id,
  ecosystem: 'npm',
  name: `pkg-${id}`,
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-11-10T00:00:00Z',
  firstSeenAt: '2026-11-10T00:00:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p1', name: 'Web', slug: 'web' },
  advisory: { id: `GHSA-${id}`, summary: null, withdrawn: false },
  ...over,
});

const vendor = {
  id: 'v1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: [],
  domains: ['acme.example'],
  revokePlaybook: [],
};
const incident = (
  id: string,
  over: Partial<IncidentItem> = {},
  notice: IncidentItem['notice'] = {
    id: `n-${id}`,
    notifiedAt: null,
    acknowledgedAt: null,
  }
): IncidentItem => ({
  id,
  title: `incident ${id}`,
  sourceUrl: null,
  publishedAt: '2026-11-09T00:00:00Z',
  confidence: 'confirmed',
  vendor,
  notice,
  ...over,
});

describe('buildInbox', () => {
  it('並べ方: 侵害された版 → 確認済みの侵害 → 脆弱な版 → 疑い、同じ重さなら新しい順', () => {
    const items = buildInbox(
      [
        finding('vuln-old', { openedAt: '2026-11-01T00:00:00Z' }),
        finding('vuln-new', { openedAt: '2026-11-11T00:00:00Z' }),
        finding('evil', {
          isMalicious: true,
          openedAt: '2026-10-01T00:00:00Z',
        }),
      ],
      [
        incident('suspected', { confidence: 'suspected' }),
        incident('confirmed'),
      ]
    );
    expect(items.map(i => i.key)).toEqual([
      'finding:evil',
      'incident:confirmed',
      'finding:vuln-new',
      'finding:vuln-old',
      'incident:suspected',
    ]);
  });

  it('知らせの無い事案と確認済みの事案は出さない（includeDone で確認済みを後ろに出す）', () => {
    const incidents = [
      incident('open'),
      incident('none', {}, null),
      incident(
        'done',
        {},
        {
          id: 'n-done',
          notifiedAt: null,
          acknowledgedAt: '2026-11-12T00:00:00Z',
        }
      ),
    ];
    expect(buildInbox([], incidents).map(i => i.key)).toEqual([
      'incident:open',
    ]);
    expect(
      buildInbox([finding('f')], incidents, { includeDone: true }).map(
        i => i.key
      )
    ).toEqual(['incident:open', 'finding:f', 'incident:done']);
  });

  it('同じ入力なら同じ順（日時が同じでも key で決まる）', () => {
    const a = buildInbox([finding('b'), finding('a')], []);
    const b = buildInbox([finding('a'), finding('b')], []);
    expect(a.map(i => i.key)).toEqual(b.map(i => i.key));
    expect(a.map(i => i.key)).toEqual(['finding:a', 'finding:b']);
  });

  it('日時が読めない項目も落とさない', () => {
    expect(buildInbox([finding('x', { openedAt: 'bad' })], [])).toHaveLength(1);
  });
});

describe('canAcknowledgeFinding', () => {
  it('侵害版で、取り下げられておらず、まだ確認されていないものだけ', () => {
    expect(
      canAcknowledgeFinding(
        finding('a', { isMalicious: true, resolvedAt: '2026-11-12T00:00:00Z' })
      )
    ).toBe(true);
    // still installed: remove the version first
    expect(canAcknowledgeFinding(finding('a2', { isMalicious: true }))).toBe(
      false
    );
    expect(canAcknowledgeFinding(finding('b'))).toBe(false);
    expect(
      canAcknowledgeFinding(
        finding('c', {
          isMalicious: true,
          resolvedAt: '2026-11-12T00:00:00Z',
          advisory: { id: 'x', summary: null, withdrawn: true },
        })
      )
    ).toBe(false);
    expect(
      canAcknowledgeFinding(
        finding('d', {
          isMalicious: true,
          acknowledgedAt: '2026-11-12T00:00:00Z',
        })
      )
    ).toBe(false);
  });
});

describe('countInbox', () => {
  it('サーバーの件数があれば、検知の件数はそれを使う（一覧は切り詰められている）', () => {
    const items = buildInbox(
      [finding('a', { isMalicious: true })],
      [incident('x')]
    );
    expect(countInbox(items, { malicious: 30, vulnerable: 400 })).toEqual({
      malicious: 30,
      vulnerable: 400,
      vendorConfirmed: 1,
      vendorSuspected: 0,
      total: 431,
    });
  });

  it('取り下げられた検知は数えない', () => {
    const items = buildInbox(
      [
        finding('gone', {
          advisory: { id: 'GHSA-x', summary: null, withdrawn: true },
        }),
      ],
      []
    );
    expect(countInbox(items).total).toBe(0);
  });

  it('種類ごとに数え、確認済みは数えない', () => {
    const items = buildInbox(
      [finding('a', { isMalicious: true }), finding('b'), finding('c')],
      [
        incident('x'),
        incident('y', { confidence: 'suspected' }),
        incident(
          'z',
          {},
          {
            id: 'n-z',
            notifiedAt: null,
            acknowledgedAt: '2026-11-12T00:00:00Z',
          }
        ),
      ],
      { includeDone: true }
    );
    expect(countInbox(items)).toEqual({
      malicious: 1,
      vulnerable: 2,
      vendorConfirmed: 1,
      vendorSuspected: 1,
      total: 5,
    });
  });
});

describe('advisoryHref', () => {
  it.each([
    [
      'GHSA-pxg6-pf52-xh8x',
      'https://osv.dev/vulnerability/GHSA-pxg6-pf52-xh8x',
    ],
    ['MAL-2026-6582', 'https://osv.dev/vulnerability/MAL-2026-6582'],
    ['../x', null],
    ['a/b', null],
    ['javascript:alert(1)', null],
    ['MAL-1:2', 'https://osv.dev/vulnerability/MAL-1%3A2'],
    ['', null],
  ])('%j → %j', (id, expected) => {
    expect(advisoryHref(id)).toBe(expected);
  });
});
