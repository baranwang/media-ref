/**
 * Keeps a film's platform pages showing whether the feature is up (#240).
 *
 * A film's official page often goes up before the feature, with only trailers. Its association is
 * right (the same page plays the film once it is out), so it stays; `associations.availability`
 * says `preview_only` until the platform lists the feature. Approval writes it from the evidence;
 * this job re-reads the page so the same association turns `feature` on its own, with nothing
 * resubmitted. It only reads the page and writes `availability`: taking a page down stays with the
 * invalidation re-check, and nothing here changes what the association maps.
 *
 * A series page mapped as a whole (an open-ended run) shows as many episodes as the page held when
 * it was approved (`associations.episode_count`). While the series airs the page keeps growing, so
 * the same daily read refreshes that count too: otherwise 《此刻的生活》's whole-show Tencent page
 * stays a 4-episode bar after the platform reached 14, and reads like an episode-level mapping (#365).
 */
import { PLATFORM_NAMESPACES } from "@media-ref/client";
import type { Db } from "@media-ref/db";
import { sql } from "kysely";
import {
  createDefaultAdapterRegistry,
  isTier2Adapter,
  type AdapterRegistry,
  type CollectionEvidenceResult,
} from "./adapters/index.ts";
import { enqueueJob, type JobExecutionOutcome, type JobHandler } from "./jobs.ts";
import { collectionAvailability, isUuid } from "./media-service.ts";

export const AVAILABILITY_REFRESH_JOB_TYPE = "availability_refresh";

/** A preview page is read again once a day; any job for it in that time holds the next one back. */
export const AVAILABILITY_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Pages queued per sweep. */
export const AVAILABILITY_REFRESH_BATCH_SIZE = 25;

/**
 * Queues a re-read for film pages shown as trailers only and read more than a day ago, and once for
 * pages of this or last year's films approved before availability was recorded (null, never read).
 * Older films are left unknown: their pages are released and shown as before.
 *
 * Also queues, once a day, series pages mapped to a season aired this or last year whose open-ended
 * run stops short of that season because the page held fewer episodes when it was read (#365).
 */
export async function enqueueAvailabilityRefreshes(
  db: Db,
  {
    now,
    batchSize = AVAILABILITY_REFRESH_BATCH_SIZE,
  }: {
    now: Date;
    batchSize?: number;
  },
): Promise<number> {
  const due = new Date(now.getTime() - AVAILABILITY_REFRESH_INTERVAL_MS);
  const recentYear = now.getUTCFullYear() - 1;
  const rows = await db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .select("a.id")
    .where("a.status", "=", "confirmed")
    .where("a.is_external_id", "=", false)
    .where("a.namespace", "in", [...PLATFORM_NAMESPACES])
    .where("m.merged_into_media_id", "is", null)
    .where((eb) =>
      eb.or([
        eb.and([
          eb("m.type", "=", "movie"),
          eb.or([
            eb.and([
              eb("a.availability", "=", "preview_only"),
              eb.or([
                eb("a.availability_checked_at", "is", null),
                eb("a.availability_checked_at", "<", due),
              ]),
            ]),
            eb.and([
              eb("a.availability", "is", null),
              eb("a.availability_checked_at", "is", null),
              eb("m.year", ">=", recentYear),
            ]),
          ]),
        ]),
        eb.and([
          eb("m.type", "=", "tv"),
          eb("a.episode_count", "is not", null),
          // Same end as the page's bar: an open, in-order run reaches its season's end unless the
          // page's own episodes run out first (`segmentsBySeason` in packages/ui/src/lib/media.ts).
          sql<boolean>`exists (
            select 1
            from segments s
            cross join lateral jsonb_array_elements(m.seasons) as season_info
            where s.association_id = a.id
              and s.episode_end is null
              and not s.non_linear
              and jsonb_typeof(season_info -> 'episodeCount') = 'number'
              and (season_info ->> 'season')::int = s.season
              -- Recent by the mapped season's own air year: a returning series airs a new season
              -- years after its premiere. The media's year stands in where the season has none.
              and coalesce(
                case when jsonb_typeof(season_info -> 'airYear') = 'number'
                  then (season_info ->> 'airYear')::int end,
                m.year
              ) >= ${recentYear}
              and s.episode_start + a.episode_count - greatest(s.target_episode_start, 1)
                < (season_info ->> 'episodeCount')::int
          )`,
        ]),
      ]),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("background_jobs")
            .select("id")
            .where(
              "dedupe_key",
              "=",
              sql<string>`${AVAILABILITY_REFRESH_JOB_TYPE} || ':' || a.id::text`,
            )
            .where((job) =>
              job.or([job("status", "in", ["pending", "leased"]), job("created_at", ">", due)]),
            ),
        ),
      ),
    )
    .orderBy(sql`a.availability_checked_at nulls first`)
    .orderBy("a.id")
    .limit(batchSize)
    .execute();

  for (const row of rows) {
    await enqueueJob(db, {
      jobType: AVAILABILITY_REFRESH_JOB_TYPE,
      payload: { associationId: row.id },
      dedupeKey: `${AVAILABILITY_REFRESH_JOB_TYPE}:${row.id}`,
      runAfter: now,
      maxAttempts: 3,
    });
  }
  return rows.length;
}

export interface AvailabilityRefreshJobOptions {
  adapterRegistry?: AdapterRegistry;
}

export function createAvailabilityRefreshJobHandler(
  options: AvailabilityRefreshJobOptions = {},
): JobHandler {
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();

  return async (ctx): Promise<JobExecutionOutcome> => {
    const associationId = ctx.job.payload.associationId;
    if (typeof associationId !== "string" || !isUuid(associationId)) {
      return {
        status: "failed",
        errorMessage: "availability_refresh job payload requires a valid associationId UUID",
      };
    }

    const association = await ctx.db
      .selectFrom("associations as a")
      .innerJoin("media as m", "m.id", "a.media_id")
      .select(["a.id", "a.namespace", "a.native_id", "a.status", "a.episode_count", "m.type"])
      .where("a.id", "=", associationId)
      .where("a.is_external_id", "=", false)
      .executeTakeFirst();
    const skip = (reason: string): JobExecutionOutcome => ({
      status: "completed",
      result: { associationId, skipped: true, reason },
    });
    if (!association) return skip("association_not_found");
    if (association.status !== "confirmed") return skip(`association_status_${association.status}`);
    const isMovie = association.type === "movie";
    if (!isMovie && association.episode_count === null) return skip("no_episode_count");
    const adapter = adapterRegistry.get(association.namespace);
    if (!adapter || !isTier2Adapter(adapter)) return skip("adapter_cannot_fetch");

    let collection: CollectionEvidenceResult;
    try {
      collection = await adapter.fetchCollection(association.native_id, ctx.outbound);
    } catch (error) {
      return {
        status: "retry",
        errorMessage: error instanceof Error ? error.message : "availability_refresh_fetch_failed",
      };
    }
    if (collection.status === "transient_error") {
      return {
        status: "retry",
        ...(collection.retryAfterMs !== undefined ? { delayMs: collection.retryAfterMs } : {}),
        errorMessage: collection.reason,
      };
    }

    // A page gone is the invalidation re-check's to take down: keep what is shown, read it again later.
    if (collection.status !== "found") {
      return {
        status: "completed",
        result: { associationId, notFound: collection.reason ?? "not_found" },
        ...(isMovie
          ? {
              async onCommit(trx) {
                await trx
                  .updateTable("associations")
                  .set({ availability_checked_at: ctx.now })
                  .where("id", "=", associationId)
                  .where("status", "=", "confirmed")
                  .execute();
              },
            }
          : {}),
      };
    }

    if (!isMovie) {
      // A series page: only the count it shows changes. An unreadable list (null) keeps the old one,
      // and so does an empty one: the bar reads 0 as unknown and would widen to the whole season,
      // while a page that lost its feature is the invalidation re-check's to judge.
      const count = collection.info.featureEpisodeCount;
      const episodeCount =
        typeof count === "number" && Number.isInteger(count) && count > 0 ? count : null;
      return {
        status: "completed",
        result: {
          associationId,
          episodeCount,
          previousEpisodeCount: association.episode_count,
        },
        async onCommit(trx) {
          if (episodeCount === null || episodeCount === association.episode_count) return;
          await trx
            .updateTable("associations")
            .set({ episode_count: episodeCount })
            .where("id", "=", associationId)
            .where("status", "=", "confirmed")
            .execute();
        },
      };
    }

    // An inconclusive read (no release marker, but no feature listed either) is not evidence the
    // feature went live: keep the stored state so a preview_only page stays eligible for the next
    // read instead of being cleared to unknown and shown as 正片.
    const availability = collectionAvailability(collection.info);
    return {
      status: "completed",
      result: { associationId, availability },
      async onCommit(trx) {
        await trx
          .updateTable("associations")
          .set({
            ...(availability != null ? { availability } : {}),
            availability_checked_at: ctx.now,
          })
          .where("id", "=", associationId)
          .where("status", "=", "confirmed")
          .execute();
      },
    };
  };
}
