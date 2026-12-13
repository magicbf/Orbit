import { safeCode } from '../app';
import type { Pool } from '../db';
import type { BlobStore } from './store';

const BATCH = 500;

/**
 * Deletes expired blobs from the store, then their rows; returns how many rows were removed. A blob
 * the store fails to delete keeps its row, so the next sweep tries again. Handles at most `BATCH`
 * blobs per call.
 */
export async function sweepExpiredBlobs(
  pool: Pool,
  store: BlobStore,
  now: number,
  log?: { warn: (obj: { code: string | null }, msg: string) => void },
): Promise<number> {
  const { rows } = await pool.query('SELECT id FROM blobs WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2', [now, BATCH]);
  let removed = 0;
  for (const row of rows) {
    const id = row.id as string;
    try {
      await store.delete(id);
    } catch (err) {
      // The code only: neither the id nor the store's own text goes to a log.
      log?.warn({ code: safeCode(err) }, 'blob delete failed');
      continue;
    }
    await pool.query('DELETE FROM blobs WHERE id = $1', [id]);
    removed++;
  }
  return removed;
}
