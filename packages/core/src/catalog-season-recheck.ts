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
 */
import type { BaselineSource, SeasonSnapshot } from "@media-ref/client";
import type { Db } from "@media-ref/db";
import { sql } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import {
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
  type ResolveCatalogTargetResult,
} from "./catalog-gateway.ts";
import {
  coversWholeCatalogEntrySeason,
  parseMediaSeasonsJson,
  placeCatalogEntrySeason,
  placeOwnCatalogEntryOnTmdbSeries,
  titleSeasonNumber,
  type CatalogEntrySeasonPlacement,
  type TmdbSeasonNames,
} from "./duplicate-merge-policy.ts";
import { enqueueJob, type JobExecutionOutcome, type JobHandler } from "./jobs.ts";
import { isUuid } from "./media-service.ts";
import { createTmdbGateway, type TmdbGateway, type TmdbGatewayConfig } from "./tmdb.ts";
import {
  moveAssociationSegments,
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
 */
export const CATALOG_SEASON_RULES_VERSION = 3;

/** Entries queued per sweep. */
export const CATALOG_SEASON_RECHECK_BATCH_SIZE = 25;
/** A check that gave up (fetches kept failing, or a sibling held the season) runs again after this. */
export const CATALOG_SEASON_RECHECK_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Revision reason of an entry this job moved; the rule and its evidence follow. */
export const CATALOG_SEASON_RECHECK_REASON = "moved_by_catalog_season_recheck";

const ENTRY_NAMESPACES = ["douban", "bangumi"] as const;
type EntryNamespace = (typeof ENTRY_NAMESPACES)[number];

function catalogSeasonInputs(db: Db, lockSeries = false) {
  const keyPrefix = `${CATALOG_SEASON_RECHECK_JOB_TYPE}:v${CATALOG_SEASON_RULES_VERSION}:`;
  const coordinates = sql<{ positions: string | null; other_baseline: boolean | null }>`(
    select string_agg(
      concat_ws(':', s.season, s.episode_start, s.episode_end, s.target_episode_start, s.baseline),
      ',' order by s.season, s.episode_start, s.target_episode_start
    ) as positions, bool_or(s.baseline <> m.baseline) as other_baseline
    from segments s where s.association_id = a.id
  )`.as("coordinates");
  const checkKey = sql<string>`${keyPrefix} || a.id::text
    || ':' || coalesce(a.current_revision_id::text, 'none')
    || ':' || a.media_id::text
    || ':' || md5(coalesce(coordinates.positions, '') || '|' || m.baseline::text || '|' || m.seasons::text)`;
  const seriesId = sql<`tv:${string}` | null>`case when not coordinates.other_baseline then (
    select case when t.status = 'confirmed' and not t.needs_review
      and t.native_id ~ '^tv:[1-9][0-9]*$' then t.native_id end
    from associations t where t.media_id = m.id and t.is_external_id and t.namespace = 'tmdb'
    ${lockSeries ? sql`for share` : sql``}
  ) end`;
  return db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .innerJoinLateral(coordinates, (join) => join.onTrue())
    .select(["a.id", checkKey.as("check_key"), seriesId.as("media_tmdb_id")])
    .where("a.is_external_id", "=", false);
}

/**
 * Queues a check for confirmed, unlocked Douban/Bangumi entries on TV media with a baseline whose
 * segments may name the wrong season: any segment in another baseline than the media's, or, on
 * Douban/Bangumi-baseline media that lists more than one regular season, segments in its baseline
 * (the job reads the entry's title, year and episode count). The job rows are the record, as in
 * the review-rules re-check: the key covers the association's revision, media and segments and
 * the media's baseline and season list. For entries in that baseline the latest job also records
 * the confirmed TMDB series ID, including an explicit null. Older jobs without this field get one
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
        eb.and([
          eb("m.baseline", "in", [...ENTRY_NAMESPACES]),
          eb("coordinates.positions", "is not", null),
          sql<boolean>`(select count(*) from jsonb_array_elements(m.seasons) as e
            where (e->>'season')::int > 0) > 1`,
        ]),
      ]),
    )
    .as("candidate");
  const rows = await db
    .selectFrom(candidates)
    .select(["id", "check_key", "media_tmdb_id"])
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
 *   season that doesn't fit means another show or other numbering, not a different season.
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
            ])
            .whereRef("s.association_id", "=", "a.id")
            .orderBy("s.season")
            .orderBy("s.episode_start"),
        ).as("segments"),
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
    if (segments.some((s) => s.season !== first.season || s.baseline !== first.baseline))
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
      season: entrySeason,
    };
    const mediaSeasons = parseMediaSeasonsJson(row.seasons);
    // Media holding its series' TMDB ID lists TMDB's seasons (#386). An entry naming no season in
    // the media's own baseline may be one season's TMDB name (#347): read those names.
    const tmdbId = row.media_tmdb_id;
    let tmdb: RecordedEntryMediaTmdb | null = null;
    if (tmdbId) {
      tmdb = { names: null };
      if (titleSeasonNumber(entry.title) === null) {
        try {
          const gateway =
            options.tmdbGateway ?? createTmdbGateway(ctx.outbound, options.tmdbConfig);
          const fetched = await gateway.fetchMediaSnapshotAndExternalIds(
            "tv",
            tmdbId.slice("tv:".length),
          );
          if (fetched?.seasonNames && fetched.externalIds.tmdb === tmdbId)
            tmdb.names = {
              names: fetched.seasonNames,
              seriesTitles: [fetched.snapshot.title, fetched.snapshot.originalTitle],
            };
        } catch (error) {
          return {
            status: "retry",
            errorMessage:
              error instanceof Error ? error.message : "catalog_season_recheck_tmdb_fetch_failed",
          };
        }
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
    };
    const placement = placeRecordedCatalogEntry(
      entry,
      { baseline: mediaBaseline, seasons: mediaSeasons, tmdb },
      current,
    );
    if (!placement) return done({ outcome: "kept", reason: "no_single_season", ...evidence });

    const target = mediaSeasons.find((s) => s.season === placement.season)!;
    const plan = planCatalogSeasonMove(
      segments.map((s) => ({
        episodeStart: s.episode_start,
        episodeEnd: s.episode_end,
        targetEpisodeStart: s.target_episode_start,
      })),
      placement,
      entrySeason.episodeCount,
      target.episodeCount,
    );
    const placed = { season: placement.season, rule: placement.rule };
    if (!plan.ok) return done({ outcome: "kept", reason: plan.reason, placed, ...evidence });

    const reason =
      `${CATALOG_SEASON_RECHECK_REASON}: ${placement.rule}: ` +
      `「${entry.title ?? key}」 (${entrySeason.airYear ?? "?"}, ${entrySeason.episodeCount} episodes) ` +
      `is season ${placement.season} of the media's ${mediaBaseline} seasons ` +
      `(${target.airYear ?? "?"}, ${target.episodeCount} episodes), ` +
      `not season ${current.season} / ${current.baseline}`;
    try {
      const moved = await moveAssociationSegments(ctx.db, {
        associationId: row.id,
        fromSeason: current.season,
        toSeason: placement.season,
        actorUserId: null,
        reason,
        episodeRange: plan.episodeRange,
        expectedRevisionId: row.current_revision_id,
        refuseLocked: true,
        // One episode fewer on the season (#386): which of the entry's episodes it lacks is
        // unknown, so no moved segment is verified, as exploration's placement flags them.
        keepNeedsReview: placement.rule === "one_episode_fewer",
        expectedMedia: {
          baseline: row.baseline,
          seasons: row.seasons,
          async verifyPlacement(trx) {
            const current = await catalogSeasonInputs(trx, true)
              .where("a.id", "=", associationId)
              .where("a.namespace", "=", namespace)
              .where("a.native_id", "=", row.native_id)
              .where("a.status", "=", "confirmed")
              .executeTakeFirst();
            return current?.check_key === row.check_key && current.media_tmdb_id === tmdbId;
          },
        },
        now: ctx.now,
      });
      return done({
        outcome: "moved",
        placed,
        revisionId: moved.revisionId,
        segments: moved.segments,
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
