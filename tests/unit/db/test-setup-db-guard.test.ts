import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  decideDbReset,
  resolveDatabaseUrl,
  runDbReset,
  truncateStatements,
  RESET_TABLES,
  UNREACHABLE_DATABASE_URL,
} from '../../helpers/db-reset-guard'

const DB = 'ceviora_ci_123_456'
const OK_URL = `postgresql://ceviora:pw@127.0.0.1:18432/${DB}`
const ok = { DATABASE_URL: OK_URL, VITEST_DB_RESET: DB }

describe('tests/setup DB reset guard (SEC-12)', () => {
  it('does not connect or TRUNCATE when DATABASE_URL is unset or blank', () => {
    for (const DATABASE_URL of [undefined, '', '   ']) {
      const d = decideDbReset({ DATABASE_URL, VITEST_DB_RESET: DB })
      expect(d.connect).toBe(false)
      expect(d.reset).toBe(false)
    }
  })

  it('does not TRUNCATE without VITEST_DB_RESET', () => {
    for (const VITEST_DB_RESET of [undefined, '', '  ']) {
      expect(decideDbReset({ DATABASE_URL: OK_URL, VITEST_DB_RESET })).toMatchObject({ connect: true, reset: false })
    }
  })

  it('TRUNCATEs only when the database name equals VITEST_DB_RESET exactly, on a local host', () => {
    expect(decideDbReset(ok).reset).toBe(true)
    expect(decideDbReset({ DATABASE_URL: `postgres://u:p@localhost:5432/${DB}`, VITEST_DB_RESET: DB }).reset).toBe(true)
    expect(decideDbReset({ DATABASE_URL: `postgresql://u:p@[::1]:5432/${DB}`, VITEST_DB_RESET: DB }).reset).toBe(true)
  })

  it('refuses when the name differs (including a dev-looking or prefix match) or "1" is used as a flag', () => {
    expect(decideDbReset({ DATABASE_URL: OK_URL, VITEST_DB_RESET: 'ceviora_ci' }).reset).toBe(false)
    expect(decideDbReset({ DATABASE_URL: OK_URL, VITEST_DB_RESET: '1' }).reset).toBe(false)
    expect(decideDbReset({ DATABASE_URL: 'postgresql://t:t@127.0.0.1:35432/ceviora', VITEST_DB_RESET: 'test' }).reset).toBe(false)
    // the name matches, but it is the dev database name on a remote host
    expect(decideDbReset({ DATABASE_URL: `postgresql://t:t@db.example.com:5432/${DB}`, VITEST_DB_RESET: DB }).reset).toBe(false)
  })

  it('refuses the four URLs that pg would read differently from a naive parse (SEC-13)', () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['postgresql://t:t@localhost:5432/test?port=35432', { VITEST_DB_RESET: 'test' }],
      ['postgresql://t:t@localhost/test?host=db.example.com', { VITEST_DB_RESET: 'test' }],
      ['socket://localhost/test?db=ceviora_dev', { VITEST_DB_RESET: 'test' }],
      ['postgresql://t:t@localhost/test', { VITEST_DB_RESET: 'test', PGPORT: '35432' }],
    ]
    for (const [DATABASE_URL, extra] of cases) {
      expect(decideDbReset({ DATABASE_URL, ...extra }).reset, DATABASE_URL).toBe(false)
    }
  })

  it('refuses query parameters of every kind, a missing port, other protocols and PG* overrides', () => {
    for (const q of ['host=x', 'hostaddr=10.0.0.1', 'port=35432', 'dbname=other', 'database=other', 'options=-c%20x=1', 'sslmode=disable']) {
      expect(decideDbReset({ DATABASE_URL: `${OK_URL}?${q}`, VITEST_DB_RESET: DB }).reset, q).toBe(false)
    }
    expect(decideDbReset({ DATABASE_URL: `postgresql://t:t@127.0.0.1/${DB}`, VITEST_DB_RESET: DB }).reset).toBe(false)
    expect(decideDbReset({ DATABASE_URL: `mysql://t:t@127.0.0.1:3306/${DB}`, VITEST_DB_RESET: DB }).reset).toBe(false)
    for (const name of ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGSERVICE'] as const) {
      expect(decideDbReset({ ...ok, [name]: 'x' }).reset, name).toBe(false)
    }
    expect(decideDbReset({ DATABASE_URL: 'not a url', VITEST_DB_RESET: DB }).reset).toBe(false)
  })

  it('points DATABASE_URL at an unreachable address when it is unset (CRO-5)', () => {
    expect(resolveDatabaseUrl({})).toBe(UNREACHABLE_DATABASE_URL)
    expect(resolveDatabaseUrl({ DATABASE_URL: ' ' })).toBe(UNREACHABLE_DATABASE_URL)
    expect(resolveDatabaseUrl({ DATABASE_URL: OK_URL })).toBe(OK_URL)
    expect(UNREACHABLE_DATABASE_URL).toBe('postgresql://x:x@127.0.0.1:1/none')
  })

  describe('wiring: what runs for a decision (CRO-4)', () => {
    it('runs nothing without a decision to reset (no env, no opt-in, refused target)', async () => {
      const exec = vi.fn(async () => undefined)
      for (const env of [{}, { DATABASE_URL: OK_URL }, { ...ok, PGPORT: '35432' }, { DATABASE_URL: 'postgresql://t:t@127.0.0.1:35432/ceviora', VITEST_DB_RESET: 'ceviora_x' }]) {
        expect(await runDbReset(decideDbReset(env), exec)).toEqual([])
      }
      expect(exec).not.toHaveBeenCalled()
    })

    it('TRUNCATEs every real table once when allowed, skipping tables that fail', async () => {
      const exec = vi.fn(async (sql: string) => {
        if (sql.includes('"users"')) throw new Error('relation does not exist')
      })
      const ran = await runDbReset(decideDbReset(ok), exec)
      expect(exec).toHaveBeenCalledTimes(RESET_TABLES.length)
      expect(ran).toEqual(truncateStatements().filter((s) => !s.includes('"users"')))
    })
  })

  it('TRUNCATE targets match the @@map table names in schema.prisma', () => {
    const schema = readFileSync(resolve(__dirname, '../../../prisma/schema.prisma'), 'utf8')
    const mapped = new Set([...schema.matchAll(/@@map\("([^"]+)"\)/g)].map((m) => m[1]))
    for (const t of RESET_TABLES) expect(mapped.has(t)).toBe(true)
  })

  it('globalSetup runs the reset once per run and setup.ts no longer TRUNCATEs per test', () => {
    const config = readFileSync(resolve(__dirname, '../../../vitest.config.ts'), 'utf8')
    expect(config).toContain("globalSetup: ['./tests/global-setup.ts']")
    const setup = readFileSync(resolve(__dirname, '../../setup.ts'), 'utf8')
    expect(setup).not.toMatch(/executeRawUnsafe|beforeEach\(/)
  })
})
