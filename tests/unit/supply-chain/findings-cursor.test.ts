import { describe, expect, it } from 'vitest';
import {
  FindingsQuerySchema,
  decodeFindingsCursor,
  encodeFindingsCursor,
} from '@/app/lib/supply-chain/team-findings';

const cursor = {
  r: 1,
  o: '2026-11-01T00:00:00.000Z',
  i: '6f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f',
};
const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString('base64url');

describe('findings cursor', () => {
  it('round-trips and is base64url (safe in a query string)', () => {
    const raw = encodeFindingsCursor(cursor);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeFindingsCursor(raw)).toEqual(cursor);
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'a+b/c='],
    ['not JSON', Buffer.from('hello').toString('base64url')],
    ['rank out of range', b64({ ...cursor, r: 4 })],
    ['negative rank', b64({ ...cursor, r: -1 })],
    ['fractional rank', b64({ ...cursor, r: 0.5 })],
    ['date is not ISO', b64({ ...cursor, o: 'yesterday' })],
    ['id is not a uuid', b64({ ...cursor, i: "x' OR 1=1 --" })],
    [
      'year 0000 (500 in toISOString)',
      b64({ ...cursor, o: '0000-01-01T00:00:00.000Z' }),
    ],
    ['before 1970', b64({ ...cursor, o: '1969-12-31T23:59:59.999Z' })],
    ['extra key', b64({ ...cursor, x: 1 })],
    ['array', b64([0, 'a', 'b'])],
    ['too long', 'A'.repeat(513)],
  ])('rejects %s', (_name, raw) => {
    expect(decodeFindingsCursor(raw)).toBeNull();
  });
});

describe('FindingsQuerySchema', () => {
  const parse = (q: Record<string, string>) => FindingsQuerySchema.safeParse(q);

  it('accepts nothing, and the documented values', () => {
    expect(parse({}).success).toBe(true);
    const r = parse({
      limit: '200',
      cursor: encodeFindingsCursor(cursor),
      projectId: cursor.i,
    });
    expect(r.success && r.data).toEqual({
      limit: 200,
      cursor,
      projectId: cursor.i,
    });
    const one = parse({ limit: '1' });
    expect(one.success && one.data.limit).toBe(1);
  });

  it.each(['0', '201', '-1', '1.5', 'abc', '', '1e2', '0001x', ' 5'])(
    'rejects limit=%j',
    limit => {
      expect(parse({ limit }).success).toBe(false);
    }
  );

  it('rejects a bad cursor and a projectId that is not a uuid', () => {
    expect(parse({ cursor: 'nope!' }).success).toBe(false);
    expect(parse({ cursor: '' }).success).toBe(false);
    expect(parse({ projectId: 'p1' }).success).toBe(false);
  });
});
