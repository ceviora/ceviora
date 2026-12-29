import { Prisma } from '@/lib/generated/prisma/client';

/** A planner setting that takes a way to run a statement out of the choice. */
type PlannerSetting = 'enable_nestloop' | 'enable_mergejoin' | 'enable_sort';

/**
 * Runs `fn` with the settings off, then puts them back. `tx` has to be a transaction: the settings last for it only, so
 * nothing stays on the connection, and outside of one they would not even reach `fn`.
 */
export async function withPlannerOff<T>(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  names: readonly PlannerSetting[],
  fn: () => Promise<T>
): Promise<T> {
  const before = await tx.$queryRaw<{ name: string; value: string }[]>(
    Prisma.sql`SELECT name, current_setting(name) AS value, set_config(name, 'off', true) FROM unnest(${names}::text[]) AS n(name)`
  );
  const result = await fn();
  // Not in a `finally`: after an error the transaction is aborted and rolled back, which drops the settings too
  await tx.$queryRaw(
    Prisma.sql`SELECT set_config(name, value, true) FROM unnest(${before.map(b => b.name)}::text[], ${before.map(b => b.value)}::text[]) AS n(name, value)`
  );
  return result;
}
