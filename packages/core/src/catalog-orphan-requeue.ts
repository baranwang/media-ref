import type { Database } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import { REVIEW_ALERT_TYPES } from "./tmdb-sync.ts";

/**
 * Makes due the backed-off catalog demands of media whose merge into `mediaId` a conflict alert,
 * open or closed, records as blocked for one of `reasons` (#551): an entry of that media has just
 * been placed, which may be what they waited on. The merge-rules requeue moves each demand once per
 * version and may have explored them before. Demands another transaction holds are left out: they
 * are being explored or moved already, and a merge must not wait on them.
 */
export async function requeueBlockedOrphansInTx(
  trx: Transaction<Database>,
  input: { mediaId: string; reasons: readonly string[]; now: Date },
): Promise<number> {
  const moved = await trx
    .updateTable("demands")
    .set({ next_eligible_at: input.now, updated_at: input.now })
    .where("id", "in", (eb) =>
      eb
        .selectFrom("demands as d")
        .select("d.id")
        .where("d.namespace_group", "=", "catalog")
        .where("d.status", "=", "not_found")
        .where("d.next_eligible_at", ">", input.now)
        .where("d.media_id", "in", (blocked) =>
          blocked
            .selectFrom("review_alerts as r")
            .innerJoin("media as m", "m.id", "r.media_id")
            .select("m.id")
            .where("r.alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
            .where("m.merged_into_media_id", "is", null)
            .where(
              sql<string>`coalesce(r.details ->> 'otherMediaId', r.details ->> 'conflictingMediaId')`,
              "=",
              input.mediaId,
            )
            .where(
              sql<string>`coalesce(r.details ->> 'lastAutoMergeBlockedReason', r.details ->> 'autoMergeBlockedReason')`,
              "in",
              [...input.reasons],
            ),
        )
        .forUpdate()
        .skipLocked(),
    )
    .returning("id")
    .execute();
  return moved.length;
}
