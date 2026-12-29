/**
 * Delete in chunks of IDs instead of one huge DELETE.
 *
 * A first run (or a run after an outage) can have millions of rows to remove; a single statement then runs into
 * statement_timeout, rolls back, and fails again at the same place on every run. Chunks of 1000-5000 IDs commit
 * independently, so each run makes progress and keeps locks and WAL bursts short.
 */
export const DELETE_BATCH_SIZE = 2000;
export const MIN_DELETE_BATCH_SIZE = 1000;
export const MAX_DELETE_BATCH_SIZE = 5000;

type DeleteResult = { count: number };

function clampBatchSize(size: number): number {
  if (!Number.isFinite(size)) return DELETE_BATCH_SIZE;
  return Math.min(MAX_DELETE_BATCH_SIZE, Math.max(MIN_DELETE_BATCH_SIZE, Math.floor(size)));
}

/** Delete a known list of IDs in chunks. Returns the total number of deleted rows. */
export async function deleteIdsInBatches(
  ids: readonly string[],
  deleteBatch: (batch: string[]) => Promise<DeleteResult>,
  batchSize: number = DELETE_BATCH_SIZE
): Promise<number> {
  const size = clampBatchSize(batchSize);
  let deleted = 0;
  for (let i = 0; i < ids.length; i += size) {
    const result = await deleteBatch(ids.slice(i, i + size));
    deleted += result.count;
  }
  return deleted;
}

/**
 * Delete everything a condition matches, one chunk at a time: select up to `batchSize` IDs (ordered, so the run is
 * deterministic), delete them, repeat until a chunk is not full. `selectIds` must apply the same condition on every
 * call. Stops if a chunk deletes nothing (the rows were removed concurrently or cannot be deleted), so it cannot spin.
 */
export async function deleteWhereInBatches(
  selectIds: (take: number) => Promise<string[]>,
  deleteBatch: (batch: string[]) => Promise<DeleteResult>,
  batchSize: number = DELETE_BATCH_SIZE
): Promise<number> {
  const size = clampBatchSize(batchSize);
  let deleted = 0;
  for (;;) {
    const ids = await selectIds(size);
    if (ids.length === 0) break;
    const { count } = await deleteBatch(ids);
    deleted += count;
    if (ids.length < size || count === 0) break;
  }
  return deleted;
}
