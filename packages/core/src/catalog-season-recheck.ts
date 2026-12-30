/**
 * Puts Douban/Bangumi entries recorded on the wrong season of their media back on the season they
 * are (#309).
 *
 * Before `ensureInitialCatalogAssociationInTx` used the media's own baseline, and before merges
 * moved an entry's season (#211), a later season's entry reused onto its series was written as its
 * own `season 1 / douban`: 「怪奇物语 第五季」 on TMDB-baseline 怪奇物语, 「鱿鱼游戏 第二季」 on
 * Douban-baseline 鱿鱼游戏's S1 (#306). Readers now ignore segments in another baseline (#308), but
 * the entry itself still sits on no season of the media, or on the wrong one, and a same-baseline
 * one still blocks the series' real season-1 entry from merging in.
 *
 * This job re-reads each such entry once per set of placement inputs and rules and places it by the
 * rules merges already use: the season its title names, with the entry's air year and its episode
 * count (or that count in parts, or one episode fewer); or, for an entry in another baseline whose
 * title names no season, the media's only season of its year and count. On media holding its
 * series' TMDB ID, a later season's entry left as the series' own `season 1` in its baseline moves
 * too (#386): the season its title names with one episode more or fewer on TMDB, or, naming none,
 * the TMDB season named as it (#347) or the series' only season of its year and count beside a
 * season 1 of another year (`placeOwnCatalogEntryOnTmdbSeries`). One that places is moved
 * through the segment correction path (`moveAssociationSegmentsInTx`), which writes a revision
 * naming the rule and the evidence; anything short of one season is left where it is, the reason in
 * the job's result. A different show by the same name (another year, another episode count) places
 * nowhere and stays. The job calls no model: one catalog fetch per entry, and one TMDB fetch for the season names
 * of an entry naming no season in its media's own baseline.
 *
 * On media holding its series' TMDB ID, a Douban entry's premiere date decides first (ADR 0009):
 * the season whose first episode aired on it, or nowhere when the premiere is refused
 * (`placeCatalogEntryByPremiere`); the rules above run only when it says neither. That reads the
 * series' episodes, one TMDB request per season. Media built from one Douban entry that took its
 * series' TMDB ID and still lists only its own season 1 moves onto the series as exploration
 * would have moved it (`placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx`).
 *
 * An approval that put an entry on its later season, non-linear, used to leave the entry's own
 * `season 1` beside it, flagged (#550): 「锻刀大赛 第六季」 on S1 E1–26 and S6, over the real first
 * season. The job drops that segment (`staleOwnSeasonSegment`) when the entry's title, or the rules
 * above, name the later season, and makes due the catalog demands of the media it had kept from
 * merging in.
 *
 * An entry whose title names a later part of a season (「石纪元 第四季 Part.2」) goes by its premiere
 * and the entries beside it alone (`placeNamedSeasonPart`, #548), on media in any baseline whose
 * season is TMDB's.
 *
 * Two more later-season entries keep a real first season out of Douban-baseline media holding its
 * series' TMDB ID (#550), both only when the media's seasons are proven to be TMDB's. One whose
 * title and premiere name the same season while TMDB counts a few episodes more covers that whole
 * season, non-linear and flagged (`placeRecordedEntryByNamedPremiere`: 「雷蒙·斯尼奇的不幸历险 第二季」).
 * One not released yet, of no episodes, that names the season after TMDB's last moves there though
 * the media doesn't list it (`unlistedNextSeason`: 「鱿鱼游戏：真人挑战赛 第三季」).
 *
 * So does one that premiered with episode 2 of the season its title names, when TMDB opens the
 * season with a special Douban files apart: it goes on its own air batch, from E2
 * (`placeRecordedEntryAfterOpener`: 「超感猎杀 第二季」 is S2 E2–11, #626).
 */
import type { BaselineSource, SeasonSnapshot } from "@media-ref/client";
import type { Database, Db } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import { requeueBlockedOrphansInTx } from "./catalog-orphan-requeue.ts";
import {
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
  type ResolveCatalogTargetResult,
} from "./catalog-gateway.ts";
import {
  fetchSeriesEpisodeAirDates,
  findCatalogEntryPremiere,
  type CatalogEntryPremiere,
  type SeriesEpisodeAirDates,
} from "./catalog-entry-premiere.ts";
import {
  coversWholeCatalogEntrySeason,
  entryNamedSeasonPart,
  loadMediaMergeCandidateSnapshotInTx,
  parseMediaSeasonsJson,
  placeCatalogEntryByPremiere,
  placeCatalogEntrySeason,
  placeNamedSeasonPart,
  placeOwnCatalogEntryOnTmdbSeries,
  placeRecordedEntryAfterOpener,
  placeRecordedEntryByNamedPremiere,
  seasonHolderOf,
  titleSeasonNumber,
  tmdbSeasonStructure,
  unlistedNextSeason,
  type CatalogEntrySeasonPlacement,
  type TmdbSeasonNames,
} from "./duplicate-merge-policy.ts";
import { enqueueJob, type JobExecutionOutcome, type JobHandler } from "./jobs.ts";
import { isUuid } from "./media-service.ts";
import {
  createTmdbGateway,
  type TmdbGateway,
  type TmdbGatewayConfig,
  type TmdbMediaFetchResult,
} from "./tmdb.ts";
import { placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx } from "./tmdb-sync.ts";
import {
  dropAssociationSeasonInTx,
  moveAssociationSegmentsInTx,
  SegmentCorrectionError,
  type SegmentEpisodeRangeInput,
} from "./segment-correction.ts";

export const CATALOG_SEASON_RECHECK_JOB_TYPE = "catalog_season_recheck";

/**
 * The version of the placement rules recorded entries are checked against. Raise it when the rules
 * below change, so every candidate entry is checked once more.
 * - 1: an entry on another baseline's season, or on a season its title contradicts (#309).
 * - 2: on media holding its series' TMDB ID, a named season with one episode fewer on TMDB, and an
 *   entry naming no season in the media's baseline placed by TMDB season name or by year and count
 *   (#386).
 * - 3: on media holding its series' TMDB ID, a named season for an entry of unknown episode count
 *   (#435); TMDB season names that number their season before a subtitle (「第 5 季 夏篇」, #435) or
 *   are dated a year off the entry's at its count (#433).
 * - 4: on media holding its series' TMDB ID, a Douban entry's premiere date first (ADR 0009), and
 *   Douban-baseline media of one entry that took its series' TMDB ID as candidates too.
 * - 5: a later part of the season its title names (「第四季 Part.2」), left on another season, moved
 *   to its episodes of that season (`placeNamedSeasonPart`, #548); a season its title names, of its
 *   year at exactly its count, over a premiere on another season, at the same count beside that
 *   season's own entry (`exactNamedSeason`, #551); the
 *   season its title names that TMDB lists undated at its count, other undated ones before it
 *   included, on TMDB-baseline media (`named_season_undated_count`, #551); and a rename that TMDB's
 *   numbered season names show (`renamedSeasonNumber`, #554). A move makes due the demands of media
 *   whose merge it may unblock (`requeueBlockedOrphansInTx`).
 * - 6: an entry's own flagged `season 1` segment left beside the later season an approval put the
 *   same episodes on is dropped (#550). So does an entry on Douban-baseline media move off S1 to the
 *   season its title and premiere name at a near count, or, unreleased, to the season its title
 *   names right after TMDB's last (#550).
 * - 7: on media holding its series' TMDB ID, an entry whose title numbers a season TMDB lacks but
 *   names 「Part N」 is placed by its premiere date there (#596).
 * - 8: an entry on Douban-baseline media that premiered with episode 2 of the season its title names,
 *   after an opening special Douban files apart, moves off S1 to its episodes there
 *   (`placeRecordedEntryAfterOpener`, #626).
 * - 9: on media holding its series' TMDB ID, the first of two seasons TMDB folds into one, numbered
 *   higher by its title, goes on that season's first year's run by its premiere date
 *   (`isFirstRunOfRenumberedSeason`, #627).
 */
export const CATALOG_SEASON_RULES_VERSION = 9;

/** Entries queued per sweep. */
export const CATALOG_SEASON_RECHECK_BATCH_SIZE = 25;
/** A check that gave up (fetches kept failing, or a sibling held the season) runs again after this. */
export const CATALOG_SEASON_RECHECK_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Revision reason of an entry this job moved; the rule and its evidence follow. */
export const CATALOG_SEASON_RECHECK_REASON = "moved_by_catalog_season_recheck";
/** Revision reason of an entry whose stale own `season 1` segment this job dropped (#550). */
export const CATALOG_SEASON_STALE_SEGMENT_REASON =
  "stale_own_season_dropped_by_catalog_season_recheck";

const ENTRY_NAMESPACES = ["douban", "bangumi"] as const;
type EntryNamespace = (typeof ENTRY_NAMESPACES)[number];

function catalogSeasonInputs(db: Db, lockSeries = false) {
  const keyPrefix = `${CATALOG_SEASON_RECHECK_JOB_TYPE}:v${CATALOG_SEASON_RULES_VERSION}:`;
  // `stale_own_season` is the shape `staleOwnSeasonSegment` reads closer (#550).
  const coordinates = sql<{
    positions: string | null;
    other_baseline: boolean | null;
    stale_own_season: boolean | null;
  }>`(
    select string_agg(
      concat_ws(':', s.season, s.episode_start, s.episode_end, s.target_episode_start, s.baseline),
      ',' order by s.season, s.episode_start, s.target_episode_start
    ) as positions, bool_or(s.baseline <> m.baseline) as other_baseline,
    count(*) = 2 and bool_and(s.target_episode_start = 1) and bool_or(s.season > 1)
      and bool_or(s.season = 1 and s.needs_review and not s.non_linear) as stale_own_season
    from segments s where s.association_id = a.id
  )`.as("coordinates");
  const checkKey = sql<string>`${keyPrefix} || a.id::text
    || ':' || coalesce(a.current_revision_id::text, 'none')
    || ':' || a.media_id::text
    || ':' || md5(coalesce(coordinates.positions, '') || '|' || m.baseline::text || '|' || m.seasons::text)`;
  // Every entry, in another baseline too: a Douban entry's premiere places it on that series
  // (ADR 0009), so a series confirmed later must queue the check again.
  const seriesId = sql<`tv:${string}` | null>`(
    select case when t.status = 'confirmed' and not t.needs_review
      and t.native_id ~ '^tv:[1-9][0-9]*$' then t.native_id end
    from associations t where t.media_id = m.id and t.is_external_id and t.namespace = 'tmdb'
    ${lockSeries ? sql`for share` : sql``}
  )`;
  const regularSeasons = sql<number>`(select count(*)::int from jsonb_array_elements(m.seasons) as e
    where (e->>'season')::int > 0)`;
  return db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .innerJoinLateral(coordinates, (join) => join.onTrue())
    .select([
      "a.id",
      checkKey.as("check_key"),
      seriesId.as("media_tmdb_id"),
      regularSeasons.as("regular_seasons"),
    ])
    .where("a.is_external_id", "=", false);
}

/**
 * Queues a check for confirmed, unlocked Douban/Bangumi entries on TV media with a baseline whose
 * segments may name the wrong season: any segment in another baseline than the media's, or, on
 * Douban/Bangumi-baseline media that lists more than one regular season or holds its series' TMDB
 * ID, segments in its baseline (the job reads the entry's title, year and episode count); or, in
 * any baseline, a flagged own season 1 beside a later season (`staleOwnSeasonSegment`, #550). The
 * job rows are the record, as in the review-rules re-check: the key covers the association's revision, media and segments and
 * the media's baseline and season list. The latest job also records the confirmed TMDB series ID,
 * including an explicit null. Older jobs without this field get one
 * more check. Compare only the latest job so removing or restoring a previous ID counts too. A
 * failed check is retried a week later. Locked associations are left out (ADR 0004 §3).
 */
export async function enqueueCatalogSeasonRechecks(
  db: Db,
  {
    now,
    batchSize = CATALOG_SEASON_RECHECK_BATCH_SIZE,
  }: {
    now: Date;
    batchSize?: number;
  },
): Promise<number> {
  const retryBefore = new Date(now.getTime() - CATALOG_SEASON_RECHECK_RETRY_MS);
  const candidates = catalogSeasonInputs(db)
    .select(["a.created_at", "coordinates.other_baseline"])
    .where("a.status", "=", "confirmed")
    .where("a.locked", "=", false)
    .where("a.namespace", "in", [...ENTRY_NAMESPACES])
    .where("m.merged_into_media_id", "is", null)
    .where("m.type", "=", "tv")
    .where("m.baseline", "is not", null)
    .where((eb) =>
      eb.or([
        eb("coordinates.other_baseline", "=", true),
        eb("coordinates.stale_own_season", "=", true),
        eb.and([
          eb("m.baseline", "in", [...ENTRY_NAMESPACES]),
          eb("coordinates.positions", "is not", null),
        ]),
      ]),
    )
    .as("candidate");
  const rows = await db
    .selectFrom(candidates)
    .select(["id", "check_key", "media_tmdb_id"])
    .where((eb) =>
      eb.or([
        eb("other_baseline", "=", true),
        eb("regular_seasons", ">", 1),
        eb("media_tmdb_id", "is not", null),
      ]),
    )
    .where(sql<boolean>`coalesce((
      select case
        when j.status in ('pending', 'leased') then false
        when j.status = 'failed' and j.updated_at <= ${retryBefore} then true
        when not (j.payload ? 'mediaTmdbId') then not candidate.other_baseline and j.status = 'completed'
        when j.result->>'reason' in ('MEDIA_CHANGED', 'ASSOCIATION_CHANGED') then true
        else (j.payload->>'mediaTmdbId') is distinct from candidate.media_tmdb_id
      end
      from background_jobs j where j.dedupe_key = candidate.check_key
      order by j.created_at desc, j.id desc limit 1
    ), true)`)
    .orderBy("created_at", "asc")
    .orderBy("id")
    .limit(batchSize)
    .execute();

  for (const row of rows) {
    await enqueueJob(db, {
      jobType: CATALOG_SEASON_RECHECK_JOB_TYPE,
      payload: {
        associationId: row.id,
        rulesVersion: CATALOG_SEASON_RULES_VERSION,
        checkKey: row.check_key,
        mediaTmdbId: row.media_tmdb_id,
      },
      dedupeKey: row.check_key,
      runAfter: now,
      maxAttempts: 3,
    });
  }
  return rows.length;
}

/** What the catalog says of the entry: its title and its own season 1 (air year, episodes). */
export interface RecordedCatalogEntry {
  namespace: EntryNamespace;
  title: string | null;
  originalTitle?: string | null;
  season: SeasonSnapshot;
}

/**
 * The media's hold on its series' TMDB ID, confirmed: its season list is then TMDB's, and the
 * series' season names (`names`, #347) when they could be read.
 */
export interface RecordedEntryMediaTmdb {
  names: TmdbSeasonNames | null;
}

/**
 * The season of the media a recorded catalog entry is, when exactly one fits; null when it stays.
 *
 * - An entry whose title names a season (「鱿鱼游戏 第二季」) is that season of the media when the
 *   media's season has the entry's air year and its episode count, that count split into parts
 *   (#225, #279), one episode more (#291) or one fewer (#386, 「干杯酒吧 第九季」's 26 集 for
 *   TMDB S9's 25), as `placeOwnCatalogEntryOnTmdbSeries` decides; with its episode count still
 *   unknown (0), on media holding its series' TMDB ID, that season of its air year (#435). Nothing
 *   else is tried: a named
 *   season that doesn't fit means another show or other numbering, not a different season. On
 *   TMDB-baseline media holding its series' TMDB ID (`confirmedSeries`), that season may be one
 *   TMDB lists undated, at exactly its count (`named_season_undated_count`, #436): 「持械入宋：
 *   第十季」 (100 集) left tv:336651's S1 for S10 (#551).
 * - An entry naming no season (「大江大河2」) whose segments are in another baseline, which say
 *   nothing in the media's numbering, goes on the media's only regular season of its air year with
 *   its episode count, or that count in parts (`placeCatalogEntrySeason`).
 * - An entry naming no season in the media's own baseline moves only on media holding its series'
 *   TMDB ID (`tmdb`), off a season without its air year and count (#386): to the TMDB season named
 *   as it (#347), or the series' only season of its year and count while TMDB's season 1 is of
 *   another year (「魔鬼的计谋：死亡重启」, 2026, 14 集 → tv:214582's S3). Without the TMDB ID its
 *   seasons may be Douban's own, which only the title tells apart.
 * - Segments already in the media's baseline on the season the title names, or on its own season,
 *   stay.
 */
export function placeRecordedCatalogEntry(
  entry: RecordedCatalogEntry,
  media: {
    baseline: BaselineSource;
    seasons: readonly SeasonSnapshot[];
    tmdb?: RecordedEntryMediaTmdb | null;
    /** Whether the media holds its series' TMDB ID, confirmed, whatever the entry's baseline. */
    confirmedSeries?: boolean;
  },
  current: { season: number; baseline: BaselineSource },
): CatalogEntrySeasonPlacement | null {
  const side = { baseline: entry.namespace, seasons: [entry.season], title: entry.title };
  const named = titleSeasonNumber(entry.title);
  const sameBaseline = current.baseline === media.baseline;
  let placement: CatalogEntrySeasonPlacement | null;
  if (named !== null) {
    if (sameBaseline && named === current.season) return null;
    // An entry of unknown count (0) places by its title's season only on the TMDB series the
    // media holds, confirmed (#435).
    placement = placeOwnCatalogEntryOnTmdbSeries(side, media.seasons, null, media.tmdb != null);
    // The season it names may be one TMDB doesn't date yet (#551).
    if (!placement && media.baseline === "tmdb" && media.confirmedSeries) {
      const undated = placeCatalogEntrySeason(
        { ...side, originalTitle: entry.originalTitle },
        { baseline: media.baseline, seasons: media.seasons, confirmedSeries: true },
      );
      if (undated?.rule === "named_season_undated_count") placement = undated;
    }
  } else if (!sameBaseline) {
    placement = placeCatalogEntrySeason(side, { baseline: media.baseline, seasons: media.seasons });
    if (placement?.rule !== "same_year_and_count" && placement?.rule !== "split_episodes")
      return null;
  } else {
    if (!media.tmdb) return null;
    const on = media.seasons.find((s) => s.season === current.season);
    if (on && on.airYear === entry.season.airYear && on.episodeCount === entry.season.episodeCount)
      return null;
    placement = placeOwnCatalogEntryOnTmdbSeries(side, media.seasons, media.tmdb.names);
  }
  if (!placement || placement.season <= 0) return null;
  if (sameBaseline && placement.season === current.season) return null;
  return placement;
}

interface RecordedSegment {
  season: number;
  episodeStart: number;
  episodeEnd: number | null;
  targetEpisodeStart: number;
  baseline: BaselineSource;
  nonLinear: boolean;
  needsReview: boolean;
}

/**
 * The later season of an entry whose own initial `season 1` segment was left beside it (#550), or
 * null: exactly two segments, both from the entry's first episode. The first is what media built
 * from the entry records, E1 on at position 1, linear, and flagged since; the second, in the
 * media's baseline on a later regular season, covers at least the same positions. An entry that
 * really spans seasons (「幽游白书」, S1–S4) has them at consecutive positions and never matches.
 */
export function staleOwnSeasonSegment(
  segments: readonly RecordedSegment[],
  mediaBaseline: BaselineSource,
): { season: number } | null {
  if (segments.length !== 2 || segments.some((s) => s.targetEpisodeStart !== 1)) return null;
  const own = segments.find((s) => s.season === 1);
  const later = segments.find((s) => s.season > 1);
  if (!own || !later || later.baseline !== mediaBaseline) return null;
  if (!own.needsReview || own.nonLinear || own.episodeStart !== 1) return null;
  const reach = (s: RecordedSegment) =>
    s.episodeEnd === null ? Infinity : s.episodeEnd - s.episodeStart + 1;
  return reach(later) >= reach(own) ? { season: later.season } : null;
}

type MovePlan =
  | { ok: true; episodeRange: SegmentEpisodeRangeInput | null }
  | { ok: false; reason: string };

/**
 * How the entry's segments land on the placed season. Split parts: one segment covering the whole
 * entry becomes the whole season, non-linear; a part of it can't say which parts it covers, so it
 * stays (#225). Otherwise positions stay, and a single open-ended segment stops at the entry's last
 * episode: the season may count one more (#291), and a closed run within the season's count is not
 * flagged for review.
 */
export function planCatalogSeasonMove(
  segments: readonly {
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
  }[],
  placement: CatalogEntrySeasonPlacement,
  entryEpisodes: number,
  seasonEpisodes: number,
): MovePlan {
  const only = segments.length === 1 ? segments[0]! : null;
  if (placement.rule === "split_episodes") {
    // From the entry's first episode: a segment offset into the entry covers a part of it.
    if (!only || only.targetEpisodeStart !== 1 || !coversWholeCatalogEntrySeason(only, placement))
      return { ok: false, reason: "split_entry_partly_mapped" };
    return {
      ok: true,
      episodeRange: {
        episodeStart: 1,
        episodeEnd: seasonEpisodes > 0 ? seasonEpisodes : null,
        targetEpisodeStart: 1,
        nonLinear: true,
      },
    };
  }
  // The entry's last episode in media coordinates: the segment keeps its offset into the entry.
  const lastEpisode = only ? only.episodeStart + entryEpisodes - only.targetEpisodeStart : 0;
  if (only && only.episodeEnd === null && lastEpisode >= only.episodeStart) {
    return {
      ok: true,
      episodeRange: {
        episodeStart: only.episodeStart,
        episodeEnd: lastEpisode,
        targetEpisodeStart: only.targetEpisodeStart,
      },
    };
  }
  return { ok: true, episodeRange: null };
}

export interface CatalogSeasonRecheckJobOptions {
  catalogConfig?: CatalogGatewayConfig;
  /** For the season names of the media's TMDB series (#347, #386). */
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  /** Tests: read the entry without the network. */
  resolveCatalogEntry?: (key: string) => Promise<ResolveCatalogTargetResult>;
}

export function createCatalogSeasonRecheckJobHandler(
  options: CatalogSeasonRecheckJobOptions = {},
): JobHandler {
  return async (ctx): Promise<JobExecutionOutcome> => {
    const associationId = ctx.job.payload.associationId;
    if (typeof associationId !== "string" || !isUuid(associationId)) {
      return {
        status: "failed",
        errorMessage: "catalog_season_recheck job payload requires a valid associationId UUID",
      };
    }
    const rulesVersion = CATALOG_SEASON_RULES_VERSION;
    const done = (result: Record<string, unknown>): JobExecutionOutcome => ({
      status: "completed",
      result: { associationId, rulesVersion, ...result },
    });
    const skip = (reason: string) => done({ skipped: true, reason });

    const row = await catalogSeasonInputs(ctx.db)
      .select([
        "a.media_id",
        "a.namespace",
        "a.native_id",
        "a.status",
        "a.locked",
        "a.current_revision_id",
        "m.type",
        "m.baseline",
        "m.seasons",
        "m.merged_into_media_id",
      ])
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom("segments as s")
            .select([
              "s.season",
              "s.episode_start",
              "s.episode_end",
              "s.target_episode_start",
              "s.baseline",
              "s.non_linear",
              "s.needs_review",
            ])
            .whereRef("s.association_id", "=", "a.id")
            .orderBy("s.season")
            .orderBy("s.episode_start"),
        ).as("segments"),
      )
      .select((eb) =>
        eb
          .selectFrom("association_revisions as r")
          .select("r.reason")
          .whereRef("r.id", "=", "a.current_revision_id")
          .as("revision_reason"),
      )
      .where("a.id", "=", associationId)
      .executeTakeFirst();
    if (!row) return skip("association_not_found");
    if (row.status !== "confirmed") return skip(`association_status_${row.status}`);
    // Not a check: fail it, so the sweep queues it again a week after it is unlocked.
    if (row.locked) return { status: "failed", errorMessage: "association_locked" };
    const namespace = row.namespace;
    if (namespace !== "douban" && namespace !== "bangumi") return skip("not_a_catalog_entry");
    if (row.merged_into_media_id !== null) return skip("media_merged");
    if (row.type !== "tv" || row.baseline === null) return skip("media_without_seasons");
    if (
      ctx.job.payload.checkKey !== undefined &&
      (row.check_key !== ctx.job.payload.checkKey ||
        row.media_tmdb_id !== ctx.job.payload.mediaTmdbId)
    )
      return done({ outcome: "kept", reason: "MEDIA_CHANGED" });
    const mediaBaseline: BaselineSource = row.baseline;

    const segments = row.segments;
    if (segments.length === 0) return skip("whole_media_entry");
    // An entry is one season of its own: segments over several seasons are a placement already.
    const first = segments[0]!;
    const stale = staleOwnSeasonSegment(
      segments.map((s) => ({
        season: s.season,
        episodeStart: s.episode_start,
        episodeEnd: s.episode_end,
        targetEpisodeStart: s.target_episode_start,
        baseline: s.baseline,
        nonLinear: s.non_linear,
        needsReview: s.needs_review,
      })),
      mediaBaseline,
    );
    if (!stale && segments.some((s) => s.season !== first.season || s.baseline !== first.baseline))
      return skip("segments_span_seasons");
    const current = { season: first.season, baseline: first.baseline };

    const key = `${namespace}:${row.native_id}`;
    let resolved: ResolveCatalogTargetResult;
    try {
      resolved = options.resolveCatalogEntry
        ? await options.resolveCatalogEntry(key)
        : await resolveCatalogTargetSnapshot(key, ctx.outbound, options.catalogConfig);
    } catch (error) {
      return {
        status: "retry",
        errorMessage:
          error instanceof Error ? error.message : "catalog_season_recheck_fetch_failed",
      };
    }
    if (resolved.status === "transient_error") {
      return {
        status: "retry",
        ...(resolved.retryAfterMs !== undefined ? { delayMs: resolved.retryAfterMs } : {}),
        errorMessage: resolved.reason,
      };
    }
    if (resolved.status !== "found") return skip(`entry_${resolved.status}`);
    const snapshot = resolved.target.snapshot;
    const entrySeason = snapshot.seasons.find((s) => s.season === 1);
    if (resolved.target.type !== "tv" || !entrySeason) return skip("entry_not_tv");

    const entry: RecordedCatalogEntry = {
      namespace,
      title: snapshot.title,
      originalTitle: snapshot.originalTitle,
      season: entrySeason,
    };
    const mediaSeasons = parseMediaSeasonsJson(row.seasons);
    const expectedMedia = {
      baseline: row.baseline,
      seasons: row.seasons,
      async verifyPlacement(trx: Transaction<Database>) {
        const current = await catalogSeasonInputs(trx, true)
          .where("a.id", "=", associationId)
          .where("a.namespace", "=", namespace)
          .where("a.native_id", "=", row.native_id)
          .where("a.status", "=", "confirmed")
          .executeTakeFirst();
        return current?.check_key === row.check_key && current.media_tmdb_id === row.media_tmdb_id;
      },
    };
    const dropStaleOwnSeason = async (
      season: number,
      support: string,
      evidence: Record<string, unknown>,
    ): Promise<JobExecutionOutcome> => {
      const on = mediaSeasons.find((s) => s.season === season);
      if (!on) return done({ outcome: "kept", reason: "season_not_in_media", ...evidence });
      try {
        const dropped = await ctx.db.transaction().execute(async (trx) => {
          const result = await dropAssociationSeasonInTx(trx, {
            associationId: row.id,
            season: 1,
            keptSeason: season,
            expectedRevisionId: row.current_revision_id,
            expectedMedia,
            reason:
              `${CATALOG_SEASON_STALE_SEGMENT_REASON}: ${support}: ` +
              `「${entry.title ?? key}」 (${entrySeason.airYear ?? "?"}, ${entrySeason.episodeCount} episodes) ` +
              `is season ${season} of the media's ${mediaBaseline} seasons, ` +
              `not also its own season 1 / ${first.baseline}`,
            now: ctx.now,
          });
          const requeuedDemands = await requeueBlockedOrphansInTx(trx, {
            mediaId: row.media_id,
            reasons: [`conflicting_catalog_association:${namespace}`],
            now: ctx.now,
          });
          return { ...result, requeuedDemands };
        });
        return done({ outcome: "dropped_stale_own_season", season, ...dropped, ...evidence });
      } catch (error) {
        if (!(error instanceof SegmentCorrectionError)) throw error;
        if (error.code === "ASSOCIATION_LOCKED")
          return { status: "failed", errorMessage: "association_locked" };
        return done({ outcome: "kept", reason: error.code, ...evidence });
      }
    };
    if (stale) {
      const named = titleSeasonNumber(entry.title);
      const evidence = { titleSeason: named, laterSeason: stale.season };
      if (named === stale.season) return dropStaleOwnSeason(stale.season, "title_season", evidence);
      // Naming another season, or its own first one: nothing says which of the two is wrong.
      if (named !== null)
        return done({ outcome: "kept", reason: "title_names_other_season", ...evidence });
    }
    // Media built from this one entry, still on its own season 1: on a series it holds, it moves
    // as a whole onto the series (ADR 0009).
    // Only the media's one catalog entry stands for it: with several, each covers a part of its
    // season, and moving the whole media by one of them would misplace the others.
    const catalogEntries = await ctx.db
      .selectFrom("associations")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("media_id", "=", row.media_id)
      .where("is_external_id", "=", false)
      .where("namespace", "in", [...ENTRY_NAMESPACES])
      .where("status", "!=", "delisted")
      .executeTakeFirstOrThrow();
    const ownEntry =
      !stale &&
      (mediaBaseline === "douban" || mediaBaseline === "bangumi") &&
      current.baseline === mediaBaseline &&
      current.season === 1 &&
      mediaSeasons.filter((s) => s.season > 0).length === 1 &&
      Number(catalogEntries.count) === 1;
    const premiereDates = namespace === "douban" ? (resolved.target.premiereDates ?? []) : [];
    // Media holding its series' TMDB ID lists TMDB's seasons (#386). An entry naming no season in
    // the media's own baseline may be one season's TMDB name (#347): read those names. A Douban
    // entry's premiere reads the series' episodes (ADR 0009).
    const tmdbId = row.media_tmdb_id;
    // The year and count rules read the series only for an entry in the media's own baseline.
    let tmdb: RecordedEntryMediaTmdb | null =
      tmdbId && current.baseline === mediaBaseline ? { names: null } : null;
    let series: TmdbMediaFetchResult | null = null;
    let premiere: CatalogEntryPremiere | null = null;
    let seriesEpisodes: SeriesEpisodeAirDates | null = null;
    // A later part of a season (「第四季 Part.2」) on another one goes by its premiere and TMDB's
    // episodes, whatever the media's baseline (#548). On the season it names, it stays.
    const part =
      ownEntry || stale
        ? null
        : entryNamedSeasonPart({ title: entry.title, originalTitle: snapshot.originalTitle });
    if (part && current.baseline === mediaBaseline && current.season === part.season)
      return done({ outcome: "kept", reason: "part_on_named_season" });
    if (part && !tmdbId) return done({ outcome: "kept", reason: "part_series_unconfirmed" });
    const wantsNames = tmdb !== null && titleSeasonNumber(entry.title) === null;
    // Still on the S1 it calls itself, though its title names a later season (#550): the premiere
    // decides when that season's count is off by a few, TMDB's list when the entry has none yet.
    const side = {
      baseline: namespace,
      seasons: [entrySeason],
      title: entry.title,
      originalTitle: snapshot.originalTitle,
    };
    const recordedMedia = {
      baseline: mediaBaseline,
      seasons: mediaSeasons,
      tmdb,
      confirmedSeries: tmdbId !== null,
    };
    const namedLater =
      !part &&
      !stale &&
      !ownEntry &&
      mediaBaseline === namespace &&
      current.baseline === mediaBaseline &&
      current.season === 1 &&
      (titleSeasonNumber(entry.title) ?? titleSeasonNumber(snapshot.originalTitle) ?? 1) > 1 &&
      placeRecordedCatalogEntry(entry, recordedMedia, current) === null;
    const premiereApplies =
      part !== null ||
      (premiereDates.length > 0 &&
        (ownEntry || mediaBaseline === "tmdb" || (namedLater && entrySeason.episodeCount > 0)));
    if (tmdbId && (wantsNames || premiereApplies || ownEntry || namedLater)) {
      try {
        const gateway = options.tmdbGateway ?? createTmdbGateway(ctx.outbound, options.tmdbConfig);
        const tvId = tmdbId.slice("tv:".length);
        const fetched = await gateway.fetchMediaSnapshotAndExternalIds("tv", tvId);
        if (fetched?.externalIds.tmdb === tmdbId) {
          series = fetched;
          if (tmdb && fetched.seasonNames)
            tmdb = {
              names: {
                names: fetched.seasonNames,
                seriesTitles: [fetched.snapshot.title, fetched.snapshot.originalTitle],
              },
            };
          const episodes = premiereApplies
            ? await fetchSeriesEpisodeAirDates(
                gateway,
                tvId,
                fetched.snapshot.seasons.map((s) => s.season),
              )
            : null;
          seriesEpisodes = episodes;
          if (episodes)
            premiere = await findCatalogEntryPremiere(
              {
                doubanId: row.native_id,
                dates: premiereDates,
                titles: [entry.title, snapshot.originalTitle],
              },
              { tvId, episodes, seasons: fetched.snapshot.seasons },
              { tmdb: gateway, outbound: ctx.outbound, db: ctx.db },
            );
        }
      } catch (error) {
        return {
          status: "retry",
          errorMessage:
            error instanceof Error ? error.message : "catalog_season_recheck_tmdb_fetch_failed",
        };
      }
    }
    const evidence = {
      entry: {
        title: entry.title,
        airYear: entrySeason.airYear ?? null,
        episodeCount: entrySeason.episodeCount,
        titleSeason: titleSeasonNumber(entry.title),
      },
      was: current,
      mediaBaseline,
      ...(tmdbId ? { mediaTmdbId: tmdbId } : {}),
      ...(premiere ? { premiere } : {}),
    };

    // A refused premiere places nothing now, but its inputs (the title, Douban's dates and filing)
    // aren't in the check key: fail it, so the sweep checks it again in a week (ADR 0009 §2).
    // TMDB's season names tell a show renamed at a later season (#464) for the premiere.
    const seriesNames = series?.seasonNames
      ? {
          names: series.seasonNames,
          seriesTitles: [series.snapshot.title, series.snapshot.originalTitle],
        }
      : null;
    const refusedPremiere = (refused: { reason: string; details: Record<string, unknown> }) =>
      ({
        status: "failed",
        errorMessage: `catalog_season_recheck_premiere_refused: ${refused.reason} ${JSON.stringify(refused.details)}`,
      }) as const;

    if (ownEntry && tmdbId) {
      if (!series) return done({ outcome: "kept", reason: "series_not_on_tmdb", ...evidence });
      // The entry's own title, dates and filing decide, as they would on the move below.
      const ownPremiere = premiere
        ? placeCatalogEntryByPremiere(side, series.snapshot.seasons, premiere, seriesNames)
        : null;
      if (ownPremiere && "refused" in ownPremiere) return refusedPremiere(ownPremiere.refused);
      const structure = {
        ...tmdbSeasonStructure(series),
        ...(premiere ? { entryPremieres: { [row.media_id]: premiere } } : {}),
      };
      const placed = await ctx.db.transaction().execute(async (trx) => {
        await trx
          .selectFrom("media")
          .select("id")
          .where("id", "=", row.media_id)
          .forUpdate()
          .execute();
        const latest = await catalogSeasonInputs(trx, true)
          .where("a.id", "=", associationId)
          .where("a.status", "=", "confirmed")
          .executeTakeFirst();
        if (latest?.check_key !== row.check_key || latest.media_tmdb_id !== tmdbId)
          return "changed";
        // The move leaves media with a locked association as it is (ADR 0004 §3), which says
        // nothing about its season: tell it apart, so the check is tried again.
        const locked = await trx
          .selectFrom("associations")
          .select("id")
          .where("media_id", "=", row.media_id)
          .where("is_external_id", "=", false)
          .where("locked", "=", true)
          .executeTakeFirst();
        if (locked) return "locked";
        return placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx(trx, {
          mediaId: row.media_id,
          tmdb: structure,
          // Placed from the entry as Douban lists it now: the media's stored count may be stale.
          ...(ownPremiere && "placement" in ownPremiere
            ? { placement: ownPremiere.placement }
            : {}),
          actorUserId: null,
          now: ctx.now,
        });
      });
      if (placed === "changed") return done({ outcome: "kept", reason: "MEDIA_CHANGED" });
      // Unlocking changes nothing in the check key: fail it, so the sweep tries again in a week.
      if (placed === "locked") return { status: "failed", errorMessage: "association_locked" };
      if (!placed) return done({ outcome: "kept", reason: "no_later_season", ...evidence });
      return done({
        outcome: "moved_onto_series",
        placed: { season: placed.season, rule: placed.rule, premiere: placed.premiere },
        ...evidence,
      });
    }

    // Read again in the move's transaction: the entries beside it are not in the check key.
    const placePart = async (trx: Transaction<Database>) => {
      const media = await loadMediaMergeCandidateSnapshotInTx(trx, row.media_id);
      const dated = part ? seriesEpisodes?.get(part.season) : undefined;
      return media
        ? placeNamedSeasonPart(
            {
              baseline: namespace,
              seasons: [entrySeason],
              title: entry.title,
              originalTitle: snapshot.originalTitle,
              // The entry is already on the media that holds the series' ID.
              matchedSeriesId: true,
            },
            { ...media, associations: media.associations.filter((a) => a.id !== row.id) },
            series?.snapshot.seasons ?? null,
            premiere,
            part && dated ? { season: part.season, episodes: dated } : null,
          )
        : null;
    };
    // The entry's episodes on a season it starts further into: a named part (#548), or the batch
    // after an opening special (#626).
    let partRange:
      | (SegmentEpisodeRangeInput & {
          season: number;
          rule: "named_season_part" | "named_season_after_opener";
        })
      | null = null;
    const only = segments.length === 1 ? segments[0]! : null;
    const whole =
      only?.target_episode_start === 1 &&
      (only.episode_end === null ||
        only.episode_end - only.episode_start + 1 === entrySeason.episodeCount);
    if (part) {
      const found = await ctx.db.transaction().execute(placePart);
      // What it waits on (the entries beside it, their titles, TMDB's episodes) isn't in the check
      // key: fail it, so the sweep checks it again in a week.
      if (!found?.ok || !whole)
        return {
          status: "failed",
          errorMessage:
            "catalog_season_recheck_part_unplaced: " +
            (found && !found.ok
              ? `${found.reason} ${JSON.stringify(found.details)}`
              : "part_entry_partly_mapped"),
        };
      partRange = {
        rule: "named_season_part",
        season: found.season,
        episodeStart: found.firstEpisode,
        episodeEnd: found.firstEpisode + entrySeason.episodeCount - 1,
        targetEpisodeStart: 1,
      };
    }

    if (namedLater && series && premiere && whole) {
      const run = placeRecordedEntryAfterOpener(
        side,
        mediaSeasons,
        series.snapshot.seasons,
        premiere,
        seriesEpisodes?.get(premiere.season) ?? [],
      );
      // Douban's filing of E1 isn't in the check key, and its lookup may have failed: fail it, so
      // the sweep checks it again in a week.
      if (run && !run.openerFiledApart)
        return {
          status: "failed",
          errorMessage: `catalog_season_recheck_opener_unverified: S${run.season} E1`,
        };
      if (run)
        partRange = {
          rule: "named_season_after_opener",
          season: run.season,
          episodeStart: run.episodeStart,
          episodeEnd: run.episodeEnd,
          targetEpisodeStart: 1,
        };
    }

    // On TMDB's own seasons, the entry's premiere decides first, a refusal included (ADR 0009).
    const byPremiere =
      premiere && !partRange && mediaBaseline === "tmdb"
        ? placeCatalogEntryByPremiere(side, mediaSeasons, premiere, seriesNames)
        : null;
    if (byPremiere && "refused" in byPremiere) return refusedPremiere(byPremiere.refused);
    if (
      !stale &&
      byPremiere &&
      current.baseline === mediaBaseline &&
      byPremiere.placement.season === current.season
    )
      return done({
        outcome: "kept",
        // Without its premiere, the season its title names over it (#551).
        reason: byPremiere.placement.premiere
          ? "premiere_on_current_season"
          : "named_season_is_current",
        ...evidence,
      });
    let placement: CatalogEntrySeasonPlacement | null = partRange
      ? { season: partRange.season, rule: "requested", episodeOffset: partRange.episodeStart - 1 }
      : (byPremiere?.placement ??
        placeRecordedCatalogEntry(entry, { ...recordedMedia, tmdb }, current));
    // Which of the season's episodes the entry has, or whether it has any, stays unknown (#550).
    let unverified = placement?.rule === "one_episode_fewer";
    let unlistedSeason: number | null = null;
    if (!placement && namedLater && series) {
      const tmdbSeasons = series.snapshot.seasons;
      placement = premiere
        ? placeRecordedEntryByNamedPremiere(side, mediaSeasons, tmdbSeasons, premiere)
        : null;
      // Only what the entry's first record says of itself, which no approval has touched since.
      const untouched =
        segments.length === 1 &&
        row.revision_reason === "initial_catalog_target" &&
        first.episode_start === 1 &&
        first.episode_end === null &&
        first.target_episode_start === 1 &&
        !first.non_linear;
      const today = ctx.now.toISOString().slice(0, 10);
      if (!placement && untouched && !premiereDates.some((d) => d <= today))
        unlistedSeason = unlistedNextSeason(side, mediaSeasons, tmdbSeasons, ctx.now);
      if (unlistedSeason !== null)
        placement = { season: unlistedSeason, rule: "named_season_unknown_count" };
      unverified = placement !== null;
    }
    if (stale)
      return placement?.season === stale.season
        ? dropStaleOwnSeason(stale.season, placement.rule, evidence)
        : done({ outcome: "kept", reason: "segments_span_seasons", ...evidence });
    if (!placement) return done({ outcome: "kept", reason: "no_single_season", ...evidence });

    const target = mediaSeasons.find((s) => s.season === placement.season) ?? {
      episodeCount: 0,
      airYear: null,
    };
    const plan: MovePlan = partRange
      ? {
          ok: true,
          episodeRange: {
            episodeStart: partRange.episodeStart,
            episodeEnd: partRange.episodeEnd,
            targetEpisodeStart: 1,
          },
        }
      : planCatalogSeasonMove(
          segments.map((s) => ({
            episodeStart: s.episode_start,
            episodeEnd: s.episode_end,
            targetEpisodeStart: s.target_episode_start,
          })),
          placement,
          entrySeason.episodeCount,
          target.episodeCount,
        );
    const placed = {
      season: placement.season,
      rule: partRange?.rule ?? placement.rule,
    };
    if (!plan.ok) return done({ outcome: "kept", reason: plan.reason, placed, ...evidence });

    const reason =
      `${CATALOG_SEASON_RECHECK_REASON}: ${placed.rule}: ` +
      (placement.premiere
        ? `premiered ${placement.premiere.date}, TMDB S${placement.season} E1 aired ` +
          `${placement.premiere.airDate}: `
        : "") +
      (partRange && premiere
        ? `premiered ${premiere.premiereDate}, TMDB S${premiere.season} E${premiere.firstEpisode} ` +
          `aired ${premiere.airDate}: `
        : "") +
      `「${entry.title ?? key}」 (${entrySeason.airYear ?? "?"}, ${entrySeason.episodeCount} episodes) ` +
      `is ${partRange ? `E${partRange.episodeStart}–${partRange.episodeEnd} of ` : ""}` +
      `season ${placement.season} of the media's ${mediaBaseline} seasons ` +
      (unlistedSeason === null
        ? `(${target.airYear ?? "?"}, ${target.episodeCount} episodes), `
        : "(not on TMDB yet), ") +
      `not season ${current.season} / ${current.baseline}`;
    try {
      const moved = await ctx.db.transaction().execute(async (trx) => {
        const result = await moveAssociationSegmentsInTx(trx, {
          associationId: row.id,
          fromSeason: current.season,
          toSeason: placement.season,
          unlistedSeason: unlistedSeason !== null,
          actorUserId: null,
          reason,
          episodeRange: plan.episodeRange,
          expectedRevisionId: row.current_revision_id,
          refuseLocked: true,
          // One episode fewer on the season (#386): which of the entry's episodes it lacks is
          // unknown, so no moved segment is verified, as exploration's placement flags them.
          keepNeedsReview: unverified,
          expectedMedia: {
            ...expectedMedia,
            async verifyPlacement(tx) {
              if (!(await expectedMedia.verifyPlacement(tx))) return false;
              // Placed over its premiere by the entry on the premiere's season (#551): still there.
              if (byPremiere && !placement.premiere && premiere?.seasonHolder) {
                const media = await loadMediaMergeCandidateSnapshotInTx(tx, row.media_id);
                const holder =
                  media &&
                  seasonHolderOf(media, namespace, premiere.season, series!.snapshot.seasons);
                if (holder?.nativeId !== premiere.seasonHolder.doubanId) return false;
              }
              if (partRange?.rule !== "named_season_part") return true;
              const again = await placePart(tx);
              return again?.ok === true && again.firstEpisode === partRange.episodeStart;
            },
          },
          now: ctx.now,
        });
        // The season it left is free, so the real first season may merge in now (#550), and the one
        // it took may say which season a neighbour is (#551).
        const requeuedDemands = await requeueBlockedOrphansInTx(trx, {
          mediaId: row.media_id,
          reasons: [
            `conflicting_catalog_association:${namespace}`,
            "premiere_title_season_conflict",
          ],
          now: ctx.now,
        });
        return { ...result, requeuedDemands };
      });
      return done({
        outcome: "moved",
        placed,
        revisionId: moved.revisionId,
        segments: moved.segments,
        requeuedDemands: moved.requeuedDemands,
        ...evidence,
      });
    } catch (error) {
      if (!(error instanceof SegmentCorrectionError)) throw error;
      // Another entry holds those episodes: maybe one this job moves later. Fail, so the sweep
      // retries in a week; the reason stays on the job.
      if (error.code === "SEGMENT_OVERLAP") {
        return {
          status: "failed",
          errorMessage: `catalog_season_recheck_blocked: ${error.message}`,
        };
      }
      // Locked while the entry was fetched: locking changes nothing in the dedupe key, so fail
      // like the locked-row check above and let the sweep queue it again once it is unlocked.
      if (error.code === "ASSOCIATION_LOCKED") {
        return { status: "failed", errorMessage: "association_locked" };
      }
      // Changed since it was read: a new revision, merge or season structure (part of the dedupe
      // key) is a check of its own.
      return done({ outcome: "kept", reason: error.code, placed, ...evidence });
    }
  };
}
