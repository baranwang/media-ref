import type { Database } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import { LOCK_NOT_AVAILABLE_SQLSTATE } from "./jobs.ts";

/**
 * Centralized registry of PostgreSQL transaction advisory lock classes
 * (`pg_advisory_xact_lock(lockClass::int4, hashtext(lockKey::text))`).
 *
 * Every advisory lock in the codebase MUST use a unique class constant from this registry
 * so unrelated domains can never accidentally serialize or collide on the same integer class.
 *
 * A transaction that takes more than one of the media locks takes them in this order (#251):
 * 1. `MEDIA_KEY`;
 * 2. `MEDIA_MERGE`, media ids ascending;
 * 3. `MEDIA_NAMESPACE`, then `EXTERNAL_ID_KEY`, `VARIANT`, `COLLECTION`;
 * 4. row locks: the `media` row, then its associations, demands and the rest; a job's commit takes
 *    its `background_jobs` row and then its change request row, as a merge does (#254).
 *    A job's row comes before its demands: claiming, starting, committing or failing an
 *    exploration job takes the job row, then (in its commit) the media, then the job's demands in
 *    id order, then that media's `platform_checks` rows sorted by platform (#283). The exploration
 *    scheduler finds demands first, so it takes a job row only with SKIP LOCKED and leaves the
 *    demand to a later tick when another transaction holds that row.
 * A transaction learns some media only after it holds later locks: an approval's duplicate merge
 * finds its partner among the catalog's external IDs or the collection's associations. It takes
 * that partner's merge lock with `tryAdvisoryLockOrThrow`, never waiting out of order (#254).
 * Everything known up front follows the order: approval takes its request's media's merge lock
 * before the request row, a job's commit that may approve takes it before its job row
 * (`JobExecutionOutcome.lockFirst`), and seed import takes the media-namespace lock before it writes
 * the media's external IDs (#254).
 */
export const ADVISORY_LOCK_CLASSES = {
  MEDIA_KEY: 1001,
  MEDIA_NAMESPACE: 1002,
  VARIANT: 1003,
  COLLECTION: 1004,
  TASK_ID: 1005,
  EXTERNAL_ID_MEDIA: 1006,
  EXTERNAL_ID_KEY: 1007,
  MEDIA_MERGE: 1008,
  SUBMIT_QUOTA: 1009,
  INVALIDATION: 1010,
  REVIEW_CORRECTION: 1011,
  CHANGE_REQUEST_DEDUPE: 1012,
} as const;

export type AdvisoryLockClass = (typeof ADVISORY_LOCK_CLASSES)[keyof typeof ADVISORY_LOCK_CLASSES];

/**
 * Takes the lock if no other transaction holds it, and otherwise throws an error with SQLSTATE
 * `55P03`, as a lock wait that hit its `lock_timeout` does: the caller rolls back and retries.
 * For a lock that comes before others this transaction already holds (see the order above).
 */
export async function tryAdvisoryLockOrThrow(
  trx: Transaction<Database>,
  lockClass: AdvisoryLockClass,
  lockKey: string,
): Promise<void> {
  const { rows } = await sql<{
    locked: boolean;
  }>`select pg_try_advisory_xact_lock(${lockClass}::int4, hashtext(${lockKey}::text)) as locked`.execute(
    trx,
  );
  if (rows[0]?.locked) return;
  throw Object.assign(
    new Error(`could not obtain advisory lock ${lockClass}:${lockKey} out of order`),
    { code: LOCK_NOT_AVAILABLE_SQLSTATE },
  );
}

export async function acquireAdvisoryLock(
  trx: Transaction<Database>,
  lockClass: AdvisoryLockClass,
  lockKey: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(${lockClass}::int4, hashtext(${lockKey}::text))`.execute(
    trx,
  );
}
