/**
 * vitest globalSetup: runs once for the whole run (not per test file), so a reset can never delete rows that a file
 * running in parallel has just created. TRUNCATE happens only when decideDbReset allows it (tests/helpers/db-reset-guard.ts).
 */
import { Client } from 'pg'
import { decideDbReset, runDbReset } from './helpers/db-reset-guard'

export default async function setup(): Promise<void> {
  const decision = decideDbReset(process.env)
  if (!decision.reset) return
  const client = new Client({ connectionString: process.env['DATABASE_URL'] })
  await client.connect()
  try {
    await runDbReset(decision, (sql) => client.query(sql))
  } finally {
    await client.end()
  }
}
