/**
 * Clears segment flags TMDB sync raised only because an airing season grew (#514).
 *
 * Until #514, TMDB sync flagged every segment of a season whose episode count changed
 * (`tmdb_season_structure_changed`), including an airing season that just gained episodes at its
 * end: 「笑有新生」 S2 going from 5 to 7 flagged bilibili's and iQIYI's S2 E1–5. TMDB numbers a
 * season's episodes from 1, so growth never moves E1–5, and those flags only hid proven positions:
 * clients fell back to the whole collection, and merges that need proven positions
 * (`joinsSeasonsOfOneCollection`) refused. Sync no longer flags them; nothing else ever clears the
 * ones already set (CONSTITUTION.md §3), so this sweep does, replaying the same rule.
 *
 * A flagged segment is cleared only when all of these hold, all read from the database:
 *
 * - the media's open `segments_needs_review` alert says `tmdb_season_structure_changed`, lists the
 *   segment's season in `changedSeasons` and not in `restructuredSeasons` (seasons whose change was
 *   more than growth while the alert was open);
 * - the media is canonical, in the TMDB baseline, with a confirmed TMDB ID; the segment is in the
 *   TMDB baseline, on a confirmed, unlocked association;
 * - the segment is exactly one of the association's current revision's segments, unflagged there:
 *   no one moved it since that revision;
 * - that revision applied a change request whose evidence check read this media's TMDB entry, and
 *   the segment lies within the season's episode count in that evidence (an open end starting
 *   within it);
 * - the season's current TMDB snapshot has the same air year and at least that many episodes.
 *
 * So the season only grew between the check that proved the segment and now, and the segment
 * reaches no episode the check did not see. Anything short of that (a revision without a change
 * request, a seed, a merge-moved segment, evidence from another catalog) leaves the flag as it is.
 *
 * Clearing writes no association revision: the segment returns to exactly what its current revision
 * already records. The alert keeps the record (`grownSeasonClearedSegments`: segment, revision,
 * change request, the episode counts compared) and is resolved, without an actor, once the media has
 * no flagged segments left. The sweep reads one batch of open alerts every quarter hour, rotating through
 * them with a cursor in `sync_state`; it calls no upstream API.
 */
import type { Db, JsonObject, StoredSegmentJson } from "@media-ref/db";
import { REVIEW_ALERT_TYPES } from "./tmdb-sync.ts";

export const GROWN_SEASON_SEGMENT_FLAGS_SYNC_KEY = "grown_season_segment_flags";

/**
 * Open alerts read per sweep: the whole backlog (200 open alerts on 2026-12-20) in one pass, so the
 * catalog demands `CATALOG_MERGE_RULES_VERSION` 4 makes due meet cleared positions.
 */
export const GROWN_SEASON_SEGMENT_FLAGS_BATCH_SIZE = 250;

const TMDB_STRUCTURE_REASON = "tmdb_season_structure_changed";

export interface ClearGrownSeasonSegmentFlagsResult {
  checkedAlerts: number;
  clearedSegments: number;
  resolvedAlerts: number;
}

function intList(raw: unknown): number[] {
  return Array.isArray(raw) ? raw.filter((v): v is number => Number.isInteger(v)) : [];
}

function asObject(raw: unknown): JsonObject | null {
  if (typeof raw === "string") {
    try {
      return asObject(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonObject) : null;
}

function seasonEntry(
  seasons: unknown,
  season: number,
): { episodeCount: number; airYear: number | null } | null {
  const list = parseJsonArray(seasons);
  const matches = list
    .map(asObject)
    .filter((entry): entry is JsonObject => entry !== null && entry.season === season);
  if (matches.length !== 1) return null;
  const { episodeCount, airYear } = matches[0]!;
  if (typeof episodeCount !== "number" || !Number.isInteger(episodeCount) || episodeCount <= 0) {
    return null;
  }
  if (airYear !== null && airYear !== undefined && typeof airYear !== "number") return null;
  return { episodeCount, airYear: airYear ?? null };
}

function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw === "string") {
    try {
      return parseJsonArray(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

/**
 * One sweep: reads the next batch of open `tmdb_season_structure_changed` alerts after the stored
 * cursor and clears the flags the module doc describes, one media per transaction.
 */
export async function clearGrownSeasonSegmentFlags(
  db: Db,
  { now, batchSize = GROWN_SEASON_SEGMENT_FLAGS_BATCH_SIZE }: { now: Date; batchSize?: number },
): Promise<ClearGrownSeasonSegmentFlagsResult> {
  const state = await db
    .selectFrom("sync_state")
    .select("metadata")
    .where("sync_key", "=", GROWN_SEASON_SEGMENT_FLAGS_SYNC_KEY)
    .executeTakeFirst();
  const cursor = typeof state?.metadata.cursor === "string" ? state.metadata.cursor : null;

  let query = db
    .selectFrom("review_alerts")
    .select("id")
    .where("alert_type", "=", REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW)
    .where("status", "=", "open")
    .where("media_id", "is not", null)
    .where((eb) => eb(eb.ref("details", "->>").key("reason"), "=", TMDB_STRUCTURE_REASON))
    .orderBy("id")
    .limit(Math.max(1, batchSize));
  if (cursor) query = query.where("id", ">", cursor);
  const alerts = await query.execute();

  const result: ClearGrownSeasonSegmentFlagsResult = {
    checkedAlerts: alerts.length,
    clearedSegments: 0,
    resolvedAlerts: 0,
  };
  for (const alert of alerts) {
    const outcome = await clearForAlert(db, alert.id, now);
    result.clearedSegments += outcome.cleared;
    if (outcome.resolved) result.resolvedAlerts += 1;
  }

  // A short batch reached the end: start over next time.
  const nextCursor = alerts.length >= Math.max(1, batchSize) ? alerts.at(-1)!.id : null;
  const metadata = JSON.stringify({
    cursor: nextCursor,
    lastRunAt: now.toISOString(),
    ...result,
  });
  await db
    .insertInto("sync_state")
    .values({
      sync_key: GROWN_SEASON_SEGMENT_FLAGS_SYNC_KEY,
      last_synced_date: now.toISOString().slice(0, 10),
      metadata,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.column("sync_key").doUpdateSet({
        last_synced_date: now.toISOString().slice(0, 10),
        metadata,
        updated_at: now,
      }),
    )
    .execute();
  return result;
}

async function clearForAlert(
  db: Db,
  alertId: string,
  now: Date,
): Promise<{ cleared: number; resolved: boolean }> {
  return db.transaction().execute(async (trx) => {
    const alert = await trx
      .selectFrom("review_alerts")
      .select("media_id")
      .where("id", "=", alertId)
      .executeTakeFirst();
    if (!alert?.media_id) return { cleared: 0, resolved: false };
    // TMDB sync takes the media row for update before it flags; so does this, so the two never
    // interleave on one media.
    const media = await trx
      .selectFrom("media")
      .select(["id", "baseline", "seasons", "merged_into_media_id"])
      .where("id", "=", alert.media_id)
      .forUpdate()
      .executeTakeFirst();
    // Read the alert again under the media lock: a sync that just finished may have changed it.
    const locked = await trx
      .selectFrom("review_alerts")
      .select(["details", "status", "media_id"])
      .where("id", "=", alertId)
      .forUpdate()
      .executeTakeFirst();
    const details = asObject(locked?.details);
    if (
      !media ||
      media.merged_into_media_id !== null ||
      media.baseline !== "tmdb" ||
      locked?.status !== "open" ||
      locked.media_id !== media.id ||
      !details ||
      details.reason !== TMDB_STRUCTURE_REASON
    ) {
      return { cleared: 0, resolved: false };
    }
    const restructured = new Set(intList(details.restructuredSeasons));
    const seasons = intList(details.changedSeasons).filter((s) => !restructured.has(s));
    if (seasons.length === 0) return { cleared: 0, resolved: false };

    const tmdb = await trx
      .selectFrom("associations")
      .select("native_id")
      .where("media_id", "=", media.id)
      .where("is_external_id", "=", true)
      .where("namespace", "=", "tmdb")
      .where("status", "=", "confirmed")
      .where("needs_review", "=", false)
      .execute();
    if (tmdb.length !== 1) return { cleared: 0, resolved: false };
    const tmdbNativeId = tmdb[0]!.native_id;

    const flagged = await trx
      .selectFrom("segments as s")
      .innerJoin("associations as a", "a.id", "s.association_id")
      .innerJoin("association_revisions as r", "r.id", "a.current_revision_id")
      .innerJoin("change_requests as cr", "cr.id", "r.change_request_id")
      .select([
        "s.id",
        "s.association_id",
        "s.season",
        "s.episode_start",
        "s.episode_end",
        "s.target_episode_start",
        "s.baseline",
        "s.non_linear",
        "r.id as revision_id",
        "r.segments as revision_segments",
        "cr.id as change_request_id",
        "cr.evidence",
      ])
      .where("a.media_id", "=", media.id)
      .where("a.is_external_id", "=", false)
      .where("a.status", "=", "confirmed")
      .where("a.locked", "=", false)
      .where("s.needs_review", "=", true)
      .where("s.baseline", "=", "tmdb")
      .where("s.season", "in", seasons)
      .forUpdate("s")
      .execute();

    const cleared: JsonObject[] = [];
    for (const seg of flagged) {
      const catalog = asObject(asObject(seg.evidence)?.catalog);
      if (!catalog || catalog.namespace !== "tmdb" || catalog.canonicalId !== tmdbNativeId)
        continue;
      const proven = seasonEntry(catalog.seasons, seg.season);
      const current = seasonEntry(media.seasons, seg.season);
      if (!proven || !current) continue;
      if (current.airYear !== proven.airYear || current.episodeCount < proven.episodeCount)
        continue;
      const within =
        seg.episode_start >= 1 &&
        seg.episode_start <= proven.episodeCount &&
        (seg.episode_end === null ||
          (seg.episode_end >= seg.episode_start && seg.episode_end <= proven.episodeCount));
      if (!within) continue;
      const inRevision = (
        parseJsonArray(seg.revision_segments) as Partial<StoredSegmentJson>[]
      ).some(
        (r) =>
          r.needsReview !== true &&
          r.season === seg.season &&
          r.episodeStart === seg.episode_start &&
          (r.episodeEnd ?? null) === seg.episode_end &&
          r.targetEpisodeStart === seg.target_episode_start &&
          r.baseline === seg.baseline &&
          Boolean(r.nonLinear) === seg.non_linear,
      );
      if (!inRevision) continue;
      cleared.push({
        segmentId: seg.id,
        associationId: seg.association_id,
        revisionId: seg.revision_id,
        changeRequestId: seg.change_request_id,
        season: seg.season,
        episodeStart: seg.episode_start,
        episodeEnd: seg.episode_end,
        checkedEpisodeCount: proven.episodeCount,
        episodeCount: current.episodeCount,
        airYear: current.airYear,
        clearedAt: now.toISOString(),
      });
    }
    if (cleared.length === 0) return { cleared: 0, resolved: false };

    await trx
      .updateTable("segments")
      .set({ needs_review: false, updated_at: now })
      .where(
        "id",
        "in",
        cleared.map((c) => c.segmentId as string),
      )
      .where("needs_review", "=", true)
      .execute();

    const stillFlagged = await trx
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select("segments.id")
      .where("associations.media_id", "=", media.id)
      .where("associations.status", "!=", "delisted")
      .where("segments.needs_review", "=", true)
      .limit(1)
      .executeTakeFirst();
    const previous = Array.isArray(details.grownSeasonClearedSegments)
      ? details.grownSeasonClearedSegments
      : [];
    await trx
      .updateTable("review_alerts")
      .set({
        details: JSON.stringify({
          ...details,
          grownSeasonClearedSegments: [...previous, ...cleared],
        }),
        ...(stillFlagged
          ? {}
          : { status: "resolved", resolved_at: now, resolved_by_user_id: null }),
      })
      .where("id", "=", alertId)
      .execute();
    return { cleared: cleared.length, resolved: !stillFlagged };
  });
}
