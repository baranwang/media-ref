import type { Database } from "@media-ref/db";
import { sql, type Transaction } from "kysely";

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
 * 4. row locks: the `media` row, then its associations, demands and the rest.
 * A merge whose partner is found only after step 3 (an approval's collection merge) takes that
 * partner's merge lock late; everything known up front follows the order.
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

export async function acquireAdvisoryLock(
  trx: Transaction<Database>,
  lockClass: AdvisoryLockClass,
  lockKey: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(${lockClass}::int4, hashtext(${lockKey}::text))`.execute(
    trx,
  );
}
