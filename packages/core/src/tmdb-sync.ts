import {
  isBaselineSource,
  isCatalogNamespace,
  isPlatformNamespace,
  validateVariantSegments,
  type BaselineSource,
  type ExternalIdNamespace,
  type MediaType,
  type NormalizedSegment,
  type PlatformNamespace,
  type SeasonSnapshot,
} from "@media-ref/client";
import type {
  AssociationNamespaceRow,
  Database,
  Db,
  JsonObject,
  ReviewAlertStatusRow,
  ReviewAlertsTable,
  SeasonSnapshotRow,
  ExternalIdNamespaceRow,
} from "@media-ref/db";
import { sql, type Selectable, type Transaction } from "kysely";
import { requeueBlockedOrphansInTx } from "./catalog-orphan-requeue.ts";
import {
  fulfillCoveredCatalogDemandsInTx,
  isMediaDemandCoveredInTx,
  mergeExternalKeyDemandsIntoMedia,
} from "./demands.ts";
import { backfillMissingExternalIdsInTx } from "./external-ids.ts";
import {
  boundedTargetCatalogEntryEnd,
  boundsOpenEndAtEntryCount,
  heldTmdbSeasonNames,
  heldTmdbSeasons,
  holdsCatalogEntryInParts,
  isUsableTitle,
  parseMediaSeasonsJson,
  heldEntryPremiere,
  placeCatalogEntryByPremiere,
  placeCatalogEntrySeasonWithTmdb,
  isCatalogEntrySource,
  loadMediaMergeCandidateSnapshotInTx,
  ownEntryOnHeldSeries,
  placeOwnCatalogEntryOnTmdbSeries,
  type ApprovedCatalogEntryPlacement,
  preferSourceAssociation,
  rebaseCatalogEntrySegments,
  requestedCatalogEntrySeason,
  retainedTargetVariantSegments,
  joinsSeasonsOfOneCollection,
  collectionJoinOnHeldSeries,
  joinedCollectionSegments,
  resolveCanonicalMediaIdInTx,
  verifyAutoMergeEligibilityInTx,
  type CatalogEntrySeasonPlacement,
  type TmdbSeasonStructure,
} from "./duplicate-merge-policy.ts";
import {
  enqueueJob,
  EVIDENCE_CHECK_JOB_TYPE,
  type BackgroundJob,
  type JobHandler,
} from "./jobs.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import type { OutboundClient } from "./outbound.ts";
import {
  createTmdbGateway,
  isTraktSyncEnabled,
  parseTmdbNativeId,
  TmdbGatewayError,
  type TmdbGateway,
  type TmdbGatewayConfig,
  type TmdbMediaFetchResult,
} from "./tmdb.ts";

export const TMDB_SYNC_JOB_TYPE = "tmdb_sync";
export const TMDB_SYNC_KEY_MOVIE = "tmdb_changes_movie";
export const TMDB_SYNC_KEY_TV = "tmdb_changes_tv";
export const TMDB_CHANGES_MAX_WINDOW_DAYS = 14;
export const DEFAULT_TMDB_FULL_REFRESH_BATCH_SIZE = 50;
// Below the 15-minute queue invocation wall clock, leaving room for the item in flight and the commit.
export const DEFAULT_TMDB_SYNC_MAX_DURATION_MS = 12 * 60_000;
/**
 * Media one full-refresh run refreshes per type. Each costs a TMDB fetch and a transaction (about
 * 250 ms), so two pages stay well inside the 15-minute invocation; the next cron tick runs the next.
 */
export const DEFAULT_TMDB_FULL_REFRESH_PAGE_SIZE = 500;

export const REVIEW_ALERT_TYPES = {
  AGENT_EXTERNAL_ID_CONFLICT: "agent_external_id_conflict",
  ASSOCIATION_CONTENT_MISMATCH: "association_content_mismatch",
  TMDB_MISSING_OR_MERGED: "tmdb_missing_or_merged",
  LOCKED_ASSOCIATION_CHALLENGED: "locked_association_challenged",
  LOCKED_ASSOCIATION_DELISTED: "locked_association_delisted",
  SEGMENTS_NEEDS_REVIEW: "segments_needs_review",
  SEED_EVIDENCE_FAILED: "seed_evidence_failed",
} as const;

export type KnownReviewAlertType = (typeof REVIEW_ALERT_TYPES)[keyof typeof REVIEW_ALERT_TYPES];

export type TmdbSyncMode = "changes" | "full_refresh" | "noop_no_tracked_media";

export interface TmdbSyncTransientError {
  mediaType: MediaType;
  mediaId?: string;
  tmdbId?: string;
  message: string;
}

export interface TmdbMediaTypeSyncSummary {
  mediaType: MediaType;
  syncKey: string;
  mode: TmdbSyncMode;
  startDate: string;
  endDate: string;
  gapDays: number;
  trackedCount: number;
  candidateCount: number;
  refreshedCount: number;
  missingCount: number;
  flaggedSegmentCount: number;
  cursorAdvanced: boolean;
  lastSyncedDate: string | null;
  /** Stopped at the deadline before every candidate was processed; the cursor did not move. */
  deadlineReached?: true;
}

export interface TmdbDailySyncResult {
  syncDate: string;
  movie: TmdbMediaTypeSyncSummary;
  tv: TmdbMediaTypeSyncSummary;
  transientErrors: TmdbSyncTransientError[];
  deadlineReached: boolean;
}

export interface RunTmdbDailySyncOptions {
  now?: Date;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  fullRefreshBatchSize?: number;
  fullRefreshPageSize?: number;
  maxChangesWindowDays?: number;
  backfillMissingTrakt?: boolean;
  /** No new item starts after this; unfinished types keep their cursor and run again next time. */
  deadline?: Date;
}

export interface EnqueueTmdbDailySyncOptions {
  now?: Date;
  priority?: number;
  maxAttempts?: number;
}

export interface EnqueueTmdbDailySyncResult {
  enqueued: boolean;
  reason:
    | "enqueued"
    | "already_active"
    | "no_tracked_media"
    | "already_synced_today"
    | "failed_today";
  syncDate: string;
  job?: BackgroundJob;
}

export interface CreateTmdbSyncJobHandlerOptions {
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  fullRefreshBatchSize?: number;
  fullRefreshPageSize?: number;
  maxChangesWindowDays?: number;
  backfillMissingTrakt?: boolean;
  maxDurationMs?: number;
}

export type MediaSyncErrorCode =
  | "INVALID_MEDIA_ID"
  | "INVALID_ALERT_ID"
  | "INVALID_BASELINE"
  | "MEDIA_NOT_FOUND"
  | "ALERT_NOT_FOUND"
  | "MERGE_SELF_NOT_ALLOWED"
  | "SEGMENT_OVERLAP"
  | "MERGE_CYCLE"
  | "MEDIA_ALREADY_MERGED"
  | "INVALID_TARGET_SEASON"
  | "TARGET_SEASON_NOT_APPLICABLE"
  | "INVALID_TARGET_EPISODE_START"
  | "TARGET_SEASON_REQUIRED"
  | "DISPLACED_SEED_CHANGED";

export class MediaSyncError extends Error {
  readonly code: MediaSyncErrorCode;
  readonly status: number;

  constructor(code: MediaSyncErrorCode, status: number, message: string) {
    super(message);
    this.name = "MediaSyncError";
    this.code = code;
    this.status = status;
  }
}

export interface ReviewAlertRecord {
  id: string;
  alertType: string;
  mediaId: string | null;
  associationId: string | null;
  status: ReviewAlertStatusRow;
  details: JsonObject;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
}

export interface ListReviewAlertsOptions {
  status?: ReviewAlertStatusRow;
  alertType?: string;
  mediaId?: string;
  limit?: number;
  offset?: number;
}

export interface ListReviewAlertsResult {
  alerts: ReviewAlertRecord[];
  total: number;
}

export interface ResolveReviewAlertInput {
  alertId: string;
  reviewerUserId: string;
  now?: Date;
}

export interface NeedsReviewSegmentItem {
  segmentId: string;
  associationId: string;
  mediaId: string;
  mediaTitle: string;
  mediaType: MediaType;
  mediaBaseline: BaselineSource | null;
  namespace: AssociationNamespaceRow;
  nativeId: string;
  variantId: string | null;
  season: number;
  episodeStart: number;
  episodeEnd: number | null;
  targetEpisodeStart: number;
  baseline: BaselineSource;
  nonLinear: boolean;
  needsReview: boolean;
  updatedAt: string;
}

export interface ListNeedsReviewSegmentsOptions {
  mediaId?: string;
  limit?: number;
  offset?: number;
}

export interface ListNeedsReviewSegmentsResult {
  segments: NeedsReviewSegmentItem[];
  total: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export interface MergeMediaInput {
  sourceMediaId: string;
  targetMediaId: string;
  actorUserId: string | null;
  reason?: string | null;
  /**
   * The target season a reviewer confirmed for a Douban/Bangumi entry's own season 1 (#211). It
   * must already be in the target's season structure; it overrides the automatic placement.
   */
  targetSeason?: number | null;
  /**
   * With `targetSeason`: the target season's episode that the entry's own episode 1 is, for a 年番
   * the target numbers on in one season (牧神记 年番2 → S1 E53, #241). The entry's segments shift
   * by it; an open end stops at the entry's last episode.
   */
  targetEpisodeStart?: number | null;
  /**
   * The season structure TMDB lists for a series, as the caller fetched it. When the target holds
   * that series' TMDB ID, confirmed, and its own seasons place nothing, the source's own season 1
   * is placed on it and the target takes those seasons (#262).
   */
  targetTmdbSeasons?: TmdbSeasonStructure | null;
  /**
   * The target's unconfirmed seed catalog entries the merge eligibility check found the placed
   * source entry contradicts (#317). Each one still unconfirmed, unlocked and on the target is
   * delisted, with a revision that says why.
   */
  displacedSeedAssociationIds?: readonly string[];
  /**
   * Shared platform collections the merge eligibility check found to hold the placed source and
   * the target as distinct seasons (#499), or as parts of one season (#510): the target's
   * association keeps its own segments and takes the source's beside them, ordered by season and
   * episode. Checked again here; one that no longer
   * joins that way stops the merge.
   */
  joinedSeasonCollections?: readonly { namespace: string; nativeId: string }[];
  /**
   * Whether the merge eligibility check found the pair matched by an IMDb/TVDB ID the target holds
   * (`sharesHeldSeriesExternalId`, #511): a season the source's title names then places where TMDB
   * counts it in segments, as the check placed it.
   */
  sharesSeriesExternalId?: boolean;
  /**
   * Whether the check found the pair matched by an ID of the TMDB series the target holds
   * (`matchesHeldSeriesId`, #542): a season the source's title names then places a few episodes
   * short of TMDB's count, as the check placed it.
   */
  matchedSeriesId?: boolean;
  /**
   * Where the approved change request the merge serves put the source's entry, as the check found
   * it on the same rows under the same locks (#540). It replaces the automatic placement.
   */
  approvedEntryPlacement?: ApprovedCatalogEntryPlacement | null;
  now?: Date;
}

export interface MergeMediaResult {
  sourceMediaId: string;
  targetMediaId: string;
  movedExternalIdCount: number;
  movedVariantCount: number;
  movedAssociationCount: number;
  flaggedSegmentCount: number;
  resolvedAlertCount: number;
  alreadyMerged: boolean;
  /** The target season the source's own season 1 moved onto, or null when it didn't move. */
  reassignedSeason: number | null;
  /** Unresolved change requests moved from the source whose segments are in its own season 1. */
  migratedChangeRequestCount: number;
}

export interface SwitchMediaBaselineInput {
  mediaId: string;
  newBaseline: BaselineSource | null;
  actorUserId?: string | null;
  reason?: string | null;
  now?: Date;
}

export interface SwitchMediaBaselineResult {
  mediaId: string;
  previousBaseline: BaselineSource | null;
  baseline: BaselineSource | null;
  flaggedSegmentCount: number;
}

type DbExecutor = Db | Transaction<Database>;

const UTC_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseUtcDateMs(dateStr: string): number {
  const match = dateStr.match(UTC_DATE_PATTERN);
  if (!match) {
    throw new Error(`Invalid UTC date string: ${dateStr}`);
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function diffUtcDays(fromDate: string, toDate: string): number {
  return Math.round((parseUtcDateMs(toDate) - parseUtcDateMs(fromDate)) / MS_PER_DAY);
}

function maxDateString(a: string | null, b: string): string {
  if (!a) {
    return b;
  }
  return a >= b ? a : b;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) {
    return raw as T[];
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(raw: unknown): JsonObject {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as JsonObject;
      }
      return {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as JsonObject;
  }
  return {};
}

function parseSeasonsSnapshot(raw: unknown): SeasonSnapshot[] {
  return parseJsonArray<SeasonSnapshotRow>(raw).map((entry) => ({
    season: entry.season,
    episodeCount: entry.episodeCount,
    airYear: entry.airYear ?? null,
  }));
}

export function detectChangedSeasons(
  oldSeasons: readonly SeasonSnapshot[],
  newSeasons: readonly SeasonSnapshot[],
): number[] {
  const nextBySeason = new Map<number, SeasonSnapshot>();
  for (const season of newSeasons) {
    nextBySeason.set(season.season, season);
  }

  const changed = new Set<number>();
  for (const prev of oldSeasons) {
    const next = nextBySeason.get(prev.season);
    if (
      !next ||
      next.episodeCount !== prev.episodeCount ||
      (next.airYear ?? null) !== (prev.airYear ?? null)
    ) {
      changed.add(prev.season);
    }
  }

  return Array.from(changed).sort((a, b) => a - b);
}

/** A season TMDB only added episodes to at its end: same air year, more episodes than before. */
export interface GrownSeason {
  season: number;
  previousEpisodeCount: number;
  episodeCount: number;
}

/**
 * Splits `detectChangedSeasons` by what the change does to positions already mapped (#514).
 *
 * - `grown`: the season kept its air year and only gained episodes. TMDB numbers a season's
 *   episodes from 1, so an airing season growing from 5 to 7 keeps E1–5 where they were: segments
 *   within the old count still point at the same episodes.
 * - `restructured`: every other change (fewer episodes, another air year, a season gone, a season
 *   whose old count was unknown). Existing episodes may have been renumbered or moved, so every
 *   segment on it is flagged as before.
 */
export function classifySeasonChanges(
  oldSeasons: readonly SeasonSnapshot[],
  newSeasons: readonly SeasonSnapshot[],
): { restructured: number[]; grown: GrownSeason[] } {
  const nextBySeason = new Map(newSeasons.map((season) => [season.season, season]));
  const restructured: number[] = [];
  const grown: GrownSeason[] = [];
  for (const season of detectChangedSeasons(oldSeasons, newSeasons)) {
    const prev = oldSeasons.find((s) => s.season === season)!;
    const next = nextBySeason.get(season);
    if (
      next &&
      (next.airYear ?? null) === (prev.airYear ?? null) &&
      Number.isInteger(prev.episodeCount) &&
      prev.episodeCount > 0 &&
      Number.isInteger(next.episodeCount) &&
      next.episodeCount > prev.episodeCount
    ) {
      grown.push({
        season,
        previousEpisodeCount: prev.episodeCount,
        episodeCount: next.episodeCount,
      });
    } else {
      restructured.push(season);
    }
  }
  return { restructured, grown };
}

function sameSeasons(a: readonly SeasonSnapshot[], b: readonly SeasonSnapshot[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (season, index) =>
        season.season === b[index]!.season &&
        season.episodeCount === b[index]!.episodeCount &&
        (season.airYear ?? null) === (b[index]!.airYear ?? null),
    )
  );
}

const SYNCED_SECONDARY_NAMESPACES = ["imdb", "tvdb", "trakt"] as const;

interface StoredSyncState {
  media: Map<
    string,
    {
      title: string;
      original_title: string | null;
      year: number | null;
      seasons: unknown;
      merged_into_media_id: string | null;
    }
  >;
  externalIds: Map<string, Array<{ namespace: string; native_id: string; locked: boolean }>>;
}

/** One read per batch, so items whose stored state already matches TMDB skip the write transaction. */
async function loadStoredSyncState(db: Db, mediaIds: string[]): Promise<StoredSyncState> {
  const [mediaRows, externalRows] = await Promise.all([
    db
      .selectFrom("media")
      .select(["id", "title", "original_title", "year", "seasons", "merged_into_media_id"])
      .where("id", "in", mediaIds)
      .execute(),
    db
      .selectFrom("associations")
      .select(["media_id", "namespace", "native_id", "locked"])
      .where("is_external_id", "=", true)
      .where("media_id", "in", mediaIds)
      .where("namespace", "in", [...SYNCED_SECONDARY_NAMESPACES])
      .execute(),
  ]);
  const externalIds: StoredSyncState["externalIds"] = new Map();
  for (const row of externalRows) {
    const list = externalIds.get(row.media_id) ?? [];
    list.push(row);
    externalIds.set(row.media_id, list);
  }
  return { media: new Map(mediaRows.map((row) => [row.id, row])), externalIds };
}

/**
 * The titles and year a TMDB refresh leaves on media: TMDB's, except that a placeholder (「?」) doesn't
 * replace the ones the media has from the entry merged into it (#661).
 */
function refreshedNames(
  media: { title: string; original_title: string | null; year: number | null },
  { title, originalTitle, year }: TmdbMediaFetchResult["snapshot"],
): { title: string; original_title: string | null; year: number | null } {
  const named = (...titles: Array<string | null>) => titles.some(isUsableTitle);
  return !named(title, originalTitle) && named(media.title, media.original_title)
    ? { title: media.title, original_title: media.original_title, year: year ?? media.year }
    : { title, original_title: originalTitle, year };
}

/**
 * True when the write transaction would change nothing but updated_at: the media is gone or merged
 * (the transaction is a no-op then too), or every synced field and external ID already matches.
 * shortcut: read before the batch's fetches, so a write landing in between can be missed until the
 * next TMDB change to the item; lock per item if that ever matters.
 */
function isStoredStateCurrent(
  stored: StoredSyncState,
  mediaId: string,
  fetched: TmdbMediaFetchResult,
  backfillOnly: boolean,
): boolean {
  const media = stored.media.get(mediaId);
  if (!media || media.merged_into_media_id !== null) {
    return true;
  }
  const externalRows = stored.externalIds.get(mediaId) ?? [];
  const externalIdsCurrent = SYNCED_SECONDARY_NAMESPACES.every((namespace) => {
    const nativeId = fetched.externalIds[namespace];
    if (!nativeId) {
      return true;
    }
    const rows = externalRows.filter((row) => row.namespace === namespace);
    // Backfill only inserts namespaces the media lacks; a full refresh also corrects unlocked IDs.
    return backfillOnly
      ? rows.length > 0
      : rows.length > 0 && rows.every((row) => row.locked || row.native_id === nativeId);
  });
  if (backfillOnly) {
    return externalIdsCurrent;
  }
  const names = refreshedNames(media, fetched.snapshot);
  return (
    externalIdsCurrent &&
    media.title === names.title &&
    media.original_title === names.original_title &&
    media.year === names.year &&
    sameSeasons(parseSeasonsSnapshot(media.seasons), fetched.snapshot.seasons)
  );
}

async function recordOpenReviewAlert(
  db: DbExecutor,
  input: {
    alertType: string;
    mediaId: string | null;
    associationId?: string | null;
    details: JsonObject;
    dedupeByMediaAndType?: boolean;
  },
): Promise<{ id: string; created: boolean }> {
  if (input.dedupeByMediaAndType && input.mediaId) {
    const existing = await db
      .selectFrom("review_alerts")
      .select(["id", "details"])
      .where("media_id", "=", input.mediaId)
      .where("alert_type", "=", input.alertType)
      .where("status", "=", "open")
      .orderBy("created_at", "desc")
      .executeTakeFirst();

    if (existing) {
      const prevDetails = parseJsonObject(existing.details);
      const mergedDetails: JsonObject = {
        ...prevDetails,
        ...input.details,
        firstDetectedAt:
          prevDetails.firstDetectedAt ?? prevDetails.detectedAt ?? input.details.detectedAt,
      };
      await db
        .updateTable("review_alerts")
        .set({
          details: JSON.stringify(mergedDetails),
        })
        .where("id", "=", existing.id)
        .execute();

      return { id: existing.id, created: false };
    }
  }

  const inserted = await db
    .insertInto("review_alerts")
    .values({
      alert_type: input.alertType,
      media_id: input.mediaId,
      association_id: input.associationId ?? null,
      status: "open",
      details: JSON.stringify(input.details),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  return { id: inserted.id, created: true };
}

async function upsertSyncState(
  db: Db,
  syncKey: string,
  lastSyncedDate: string,
  metadata: JsonObject,
  now: Date,
): Promise<string> {
  const row = await db
    .insertInto("sync_state")
    .values({
      sync_key: syncKey,
      last_synced_date: lastSyncedDate,
      metadata: JSON.stringify(metadata),
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.column("sync_key").doUpdateSet({
        last_synced_date: sql<string>`greatest(sync_state.last_synced_date, excluded.last_synced_date)`,
        metadata: JSON.stringify(metadata),
        updated_at: now,
      }),
    )
    .returning("last_synced_date")
    .executeTakeFirstOrThrow();

  return row.last_synced_date;
}

async function syncSingleMediaType(
  db: Db,
  gateway: TmdbGateway,
  mediaType: MediaType,
  today: string,
  now: Date,
  fullRefreshBatchSize: number,
  fullRefreshPageSize: number,
  maxChangesWindowDays: number,
  traktBackfillEnabled: boolean,
  transientErrors: TmdbSyncTransientError[],
  deadline: Date | undefined,
): Promise<TmdbMediaTypeSyncSummary> {
  const pastDeadline = () => deadline !== undefined && Date.now() >= deadline.getTime();
  const syncKey = mediaType === "movie" ? TMDB_SYNC_KEY_MOVIE : TMDB_SYNC_KEY_TV;

  const [trackedRows, existingCursor] = await Promise.all([
    db
      .selectFrom("media")
      .innerJoin("associations as external_ids", "external_ids.media_id", "media.id")
      .where("external_ids.is_external_id", "=", true)
      .select((eb) => [
        "media.id as media_id",
        "media.type as type",
        "media.title as title",
        "external_ids.native_id as tmdb_native_id",
        eb
          .exists(
            eb
              .selectFrom("associations as trakt_ext")
              .select("trakt_ext.id")
              .whereRef("trakt_ext.media_id", "=", "media.id")
              .where("trakt_ext.is_external_id", "=", true)
              .where("trakt_ext.namespace", "=", "trakt"),
          )
          .as("has_trakt"),
      ])
      .where("media.merged_into_media_id", "is", null)
      .where("media.type", "=", mediaType)
      .where("external_ids.namespace", "=", "tmdb")
      .orderBy("media.id", "asc")
      .execute(),
    db
      .selectFrom("sync_state")
      .select(["sync_key", "last_synced_date", "metadata"])
      .where("sync_key", "=", syncKey)
      .executeTakeFirst(),
  ]);

  const parsedTracked = trackedRows
    .map((row) => {
      const parsed = parseTmdbNativeId(row.tmdb_native_id);
      if (!parsed || parsed.type !== mediaType) {
        return null;
      }
      return {
        mediaId: row.media_id,
        title: row.title,
        tmdbType: parsed.type,
        tmdbId: parsed.id,
        tmdbNativeId: row.tmdb_native_id,
        hasTrakt: Boolean(row.has_trakt),
        backfillOnly: false,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (parsedTracked.length === 0) {
    const targetDate = maxDateString(existingCursor?.last_synced_date ?? null, today);
    const savedDate = await upsertSyncState(
      db,
      syncKey,
      targetDate,
      {
        mode: "noop_no_tracked_media",
        syncDate: today,
        trackedCount: 0,
        refreshedCount: 0,
        missingCount: 0,
        flaggedSegmentCount: 0,
        lastRunAt: now.toISOString(),
      },
      now,
    );

    return {
      mediaType,
      syncKey,
      mode: "noop_no_tracked_media",
      startDate: today,
      endDate: today,
      gapDays: existingCursor ? diffUtcDays(existingCursor.last_synced_date, today) : 0,
      trackedCount: 0,
      candidateCount: 0,
      refreshedCount: 0,
      missingCount: 0,
      flaggedSegmentCount: 0,
      cursorAdvanced: true,
      lastSyncedDate: savedDate,
    };
  }

  const gapDays = existingCursor ? diffUtcDays(existingCursor.last_synced_date, today) : 0;
  const mode: TmdbSyncMode = gapDays > maxChangesWindowDays ? "full_refresh" : "changes";
  const startDate = existingCursor && gapDays >= 0 ? existingCursor.last_synced_date : today;
  const endDate = today;

  const existingMetadata = parseJsonObject(existingCursor?.metadata);
  const prevBackfillCursor =
    typeof existingMetadata.traktBackfillAfterMediaId === "string"
      ? existingMetadata.traktBackfillAfterMediaId
      : null;
  let nextBackfillCursor: string | null = prevBackfillCursor;
  let traktBackfillCount = 0;
  // Items whose refresh failed last run: retried with this run's changes, so one item that keeps
  // failing never holds the cursor back for everything else.
  const retryTmdbIds = Array.isArray(existingMetadata.retryTmdbIds)
    ? existingMetadata.retryTmdbIds.filter((id): id is string => typeof id === "string")
    : [];

  // A full refresh runs one page of media (by id) per run and keeps its place in the metadata; the
  // date cursor advances only after the last page.
  const prevFullRefreshCursor =
    mode === "full_refresh" && typeof existingMetadata.fullRefreshAfterMediaId === "string"
      ? existingMetadata.fullRefreshAfterMediaId
      : null;
  let nextFullRefreshCursor: string | null = null;
  // The day the first page ran: after the last page the cursor resumes from it, so changes to
  // media refreshed on an earlier page are still caught up.
  const fullRefreshStartedOn =
    prevFullRefreshCursor && typeof existingMetadata.fullRefreshStartedOn === "string"
      ? existingMetadata.fullRefreshStartedOn
      : today;

  const unfinished = (deadlineReached: boolean): TmdbMediaTypeSyncSummary => ({
    mediaType,
    syncKey,
    mode,
    startDate,
    endDate,
    gapDays,
    trackedCount: parsedTracked.length,
    candidateCount: 0,
    refreshedCount: 0,
    missingCount: 0,
    flaggedSegmentCount: 0,
    cursorAdvanced: false,
    lastSyncedDate: existingCursor?.last_synced_date ?? null,
    ...(deadlineReached ? { deadlineReached: true as const } : {}),
  });
  if (pastDeadline()) {
    return unfinished(true);
  }

  let candidates = parsedTracked;
  if (mode === "full_refresh") {
    const remaining = prevFullRefreshCursor
      ? parsedTracked.filter((entry) => entry.mediaId > prevFullRefreshCursor)
      : parsedTracked;
    candidates = remaining.slice(0, fullRefreshPageSize);
    if (remaining.length > candidates.length) {
      nextFullRefreshCursor = candidates.at(-1)!.mediaId;
    }
  } else {
    try {
      const changes = await gateway.fetchChanges(mediaType, { startDate, endDate });
      const changedIdSet = new Set([...changes.changedIds, ...retryTmdbIds]);
      const changedCandidates = parsedTracked.filter((entry) => changedIdSet.has(entry.tmdbId));
      let backfillCandidates: typeof parsedTracked = [];
      if (traktBackfillEnabled) {
        const missingTrakt = parsedTracked.filter(
          (entry) => !changedIdSet.has(entry.tmdbId) && !entry.hasTrakt,
        );
        if (missingTrakt.length > 0) {
          const tail = prevBackfillCursor
            ? missingTrakt.filter((entry) => entry.mediaId > prevBackfillCursor)
            : missingTrakt;
          const head = prevBackfillCursor
            ? missingTrakt.filter((entry) => entry.mediaId <= prevBackfillCursor)
            : [];
          backfillCandidates = [...tail, ...head]
            .slice(0, fullRefreshBatchSize)
            .map((entry) => ({ ...entry, backfillOnly: true }));
          traktBackfillCount = backfillCandidates.length;
          nextBackfillCursor = backfillCandidates.at(-1)?.mediaId ?? prevBackfillCursor;
        } else {
          nextBackfillCursor = null;
        }
      }
      candidates = [...changedCandidates, ...backfillCandidates];
    } catch (error) {
      transientErrors.push({
        mediaType,
        message: error instanceof Error ? error.message : String(error),
      });
      return unfinished(false);
    }
  }

  let refreshedCount = 0;
  let missingCount = 0;
  let flaggedSegmentCount = 0;
  const failedTmdbIds: string[] = [];
  let deadlineReached = false;
  // Candidates are processed in order; the ones past this index were left for the next run.
  let attemptedCount = 0;

  batches: for (let offset = 0; offset < candidates.length; offset += fullRefreshBatchSize) {
    const batch = candidates.slice(offset, offset + fullRefreshBatchSize);
    if (pastDeadline()) {
      deadlineReached = true;
      break;
    }
    const stored = await loadStoredSyncState(
      db,
      batch.map((item) => item.mediaId),
    );

    for (const item of batch) {
      if (pastDeadline()) {
        deadlineReached = true;
        break batches;
      }
      attemptedCount += 1;
      let fetched = null;
      let isNotFound = false;

      try {
        fetched = await gateway.fetchMediaSnapshotAndExternalIds(item.tmdbType, item.tmdbId, {
          throwOnNotFound: true,
        });
        if (!fetched) {
          isNotFound = true;
        }
      } catch (error) {
        if (error instanceof TmdbGatewayError && error.code === "TMDB_NOT_FOUND") {
          isNotFound = true;
        } else {
          failedTmdbIds.push(item.tmdbId);
          transientErrors.push({
            mediaType,
            mediaId: item.mediaId,
            tmdbId: item.tmdbId,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }

      if (isNotFound || !fetched) {
        missingCount += 1;
        if (item.backfillOnly) continue;
        await recordOpenReviewAlert(db, {
          alertType: REVIEW_ALERT_TYPES.TMDB_MISSING_OR_MERGED,
          mediaId: item.mediaId,
          details: {
            tmdbExternalKey: `tmdb:${item.tmdbType}:${item.tmdbId}`,
            mediaTitle: item.title,
            detectedAt: now.toISOString(),
            reason:
              "TMDB returned 404 Not Found; item may have been deleted or merged without a redirect target",
          },
          dedupeByMediaAndType: true,
        });
        continue;
      }

      if (isStoredStateCurrent(stored, item.mediaId, fetched, item.backfillOnly)) {
        const media = stored.media.get(item.mediaId);
        if (!item.backfillOnly && media && media.merged_into_media_id === null) {
          refreshedCount += 1;
        }
        continue;
      }

      const txResult = await db.transaction().execute(async (trx) => {
        const currentMedia = await trx
          .selectFrom("media")
          .innerJoin("associations as tmdb", "tmdb.media_id", "media.id")
          .select([
            "media.id",
            "media.title",
            "media.original_title",
            "media.year",
            "media.seasons",
            "media.merged_into_media_id",
          ])
          .where("media.id", "=", item.mediaId)
          .where("tmdb.is_external_id", "=", true)
          .where("tmdb.namespace", "=", "tmdb")
          .where("tmdb.native_id", "=", item.tmdbNativeId)
          .where("tmdb.status", "=", "confirmed")
          .where("tmdb.needs_review", "=", false)
          .forUpdate()
          .executeTakeFirst();

        if (!currentMedia || currentMedia.merged_into_media_id !== null) {
          return { refreshed: false, newlyFlagged: 0 };
        }

        const oldSeasons = parseSeasonsSnapshot(currentMedia.seasons);
        if (item.backfillOnly) {
          const { insertedKeys } = await backfillMissingExternalIdsInTx(trx, {
            mediaId: currentMedia.id,
            externalIds: fetched.externalIds,
            requiredExistingKey: `tmdb:${item.tmdbNativeId}`,
            now,
          });
          await mergeExternalKeyDemandsIntoMedia(trx, {
            mediaId: currentMedia.id,
            mediaType,
            seasons: oldSeasons,
            externalKeys: insertedKeys,
            now,
          });
          return { refreshed: false, newlyFlagged: 0 };
        }

        const newSeasons = fetched.snapshot.seasons;
        const changedSeasons = detectChangedSeasons(oldSeasons, newSeasons);

        await trx
          .updateTable("media")
          .set({
            ...refreshedNames(currentMedia, fetched.snapshot),
            seasons: JSON.stringify(newSeasons),
            updated_at: now,
          })
          .where("id", "=", currentMedia.id)
          .execute();

        const secondaryExternalIds: Array<{ namespace: ExternalIdNamespace; nativeId: string }> =
          [];
        if (fetched.externalIds.imdb) {
          secondaryExternalIds.push({ namespace: "imdb", nativeId: fetched.externalIds.imdb });
        }
        if (fetched.externalIds.tvdb) {
          secondaryExternalIds.push({ namespace: "tvdb", nativeId: fetched.externalIds.tvdb });
        }
        if (fetched.externalIds.trakt) {
          secondaryExternalIds.push({ namespace: "trakt", nativeId: fetched.externalIds.trakt });
        }

        for (const ext of secondaryExternalIds) {
          const existingExt = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", true)
            .select(["id", "native_id", "locked"])
            .where("media_id", "=", currentMedia.id)
            .where("namespace", "=", ext.namespace)
            .executeTakeFirst();

          if (existingExt && (existingExt.locked || existingExt.native_id === ext.nativeId)) {
            continue;
          }

          const claimedByOther = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", true)
            .select(["id", "media_id", "status", "needs_review"])
            .where("namespace", "=", ext.namespace)
            .where("native_id", "=", ext.nativeId)
            .where("media_id", "!=", currentMedia.id)
            .forShare()
            .executeTakeFirst();

          if (claimedByOther) {
            if (claimedByOther.status !== "confirmed" || claimedByOther.needs_review) continue;
            const canonicalOtherId = await resolveCanonicalMediaIdInTx(
              trx,
              claimedByOther.media_id,
            );
            if (canonicalOtherId && canonicalOtherId !== currentMedia.id) {
              // No TMDB season structure is passed: this transaction rewrote the season list and only
              // later flags the segments a change puts in doubt, so a Douban/Bangumi-baseline media's
              // segments prove no season here. Such a conflict is recorded, and its retry merges it.
              const eligibility = await verifyAutoMergeEligibilityInTx(trx, {
                mediaIdA: currentMedia.id,
                mediaIdB: canonicalOtherId,
                extraTitlesByMediaId: new Map([
                  [currentMedia.id, [fetched.snapshot.title, fetched.snapshot.originalTitle]],
                ]),
                acquireMergeLocks: true,
              });
              let blockReason = eligibility.eligible ? null : eligibility.blockReason;
              if (eligibility.eligible && eligibility.targetMediaId === currentMedia.id) {
                try {
                  await mergeMediaInTx(trx, {
                    sourceMediaId: eligibility.sourceMediaId,
                    targetMediaId: eligibility.targetMediaId,
                    actorUserId: null,
                    reason: `tmdb_sync_external_id_duplicate:${ext.namespace}:${ext.nativeId}`,
                    // The episode gap the eligibility check placed the entry in (#312).
                    ...(eligibility.catalogEntryRange
                      ? {
                          targetSeason: eligibility.catalogEntryRange.season,
                          targetEpisodeStart: eligibility.catalogEntryRange.firstEpisode,
                        }
                      : {}),
                    displacedSeedAssociationIds: eligibility.displacedSeedAssociationIds,
                    // Else the source's positions in a shared collection would be dropped (#524).
                    joinedSeasonCollections: eligibility.joinedCollections,
                    now,
                  });
                } catch (error) {
                  // A seed to delist changed after the check (#317); nothing was written yet.
                  if (!(error instanceof MediaSyncError && error.code === "DISPLACED_SEED_CHANGED"))
                    throw error;
                  blockReason = "displaced_seed_changed";
                }
              }
              if (blockReason !== null) {
                await recordExternalIdConflictAlertInTx(trx, {
                  mediaId: currentMedia.id,
                  otherMediaId: canonicalOtherId,
                  namespace: ext.namespace,
                  nativeId: ext.nativeId,
                  blockReason,
                  now,
                });
              }
            } else if (canonicalOtherId === currentMedia.id && !existingExt) {
              await trx
                .updateTable("associations")
                .where("is_external_id", "=", true)
                .set({
                  media_id: currentMedia.id,
                  source: "sync",
                  updated_at: now,
                })
                .where("id", "=", claimedByOther.id)
                .execute();
              continue;
            }
          }

          const postMergeExt = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", true)
            .select(["id", "native_id", "locked"])
            .where("media_id", "=", currentMedia.id)
            .where("namespace", "=", ext.namespace)
            .executeTakeFirst();

          const stillClaimed = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", true)
            .select("id")
            .where("namespace", "=", ext.namespace)
            .where("native_id", "=", ext.nativeId)
            .where("media_id", "!=", currentMedia.id)
            .executeTakeFirst();

          if (postMergeExt) {
            if (!postMergeExt.locked && postMergeExt.native_id !== ext.nativeId && !stillClaimed) {
              await trx
                .updateTable("associations")
                .where("is_external_id", "=", true)
                .set({
                  native_id: ext.nativeId,
                  source: "sync",
                  updated_at: now,
                })
                .where("id", "=", postMergeExt.id)
                .execute();
            }
          } else if (!stillClaimed) {
            await trx
              .insertInto("associations")
              .values({
                status: "confirmed",
                is_external_id: true,
                media_id: currentMedia.id,
                namespace: ext.namespace,
                native_id: ext.nativeId,
                locked: false,
                source: "sync",
              })
              .onConflict((oc) => oc.doNothing())
              .execute();
          }
        }

        let newlyFlagged = 0;
        if (changedSeasons.length > 0) {
          const assocRows = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", false)
            .select("id")
            .where("media_id", "=", currentMedia.id)
            .where("status", "!=", "delisted")
            .execute();

          if (assocRows.length > 0) {
            const assocIds = assocRows.map((row) => row.id);
            const { restructured, grown } = classifySeasonChanges(oldSeasons, newSeasons);
            const updatedSegments = await trx
              .updateTable("segments")
              .set({
                needs_review: true,
                updated_at: now,
              })
              .where("association_id", "in", assocIds)
              .where("needs_review", "=", false)
              .where((eb) =>
                eb.or([
                  ...(restructured.length > 0 ? [eb("season", "in", restructured)] : []),
                  // A season that only grew (#514): its TMDB episodes within the old count kept
                  // their numbers, so only segments reaching past that count, or not in TMDB's
                  // numbering, are in question.
                  ...grown.map((g) =>
                    eb.and([
                      eb("season", "=", g.season),
                      eb.not(
                        eb.and([
                          eb("baseline", "=", "tmdb"),
                          eb("episode_start", "<=", g.previousEpisodeCount),
                          eb.or([
                            eb("episode_end", "is", null),
                            eb("episode_end", "<=", g.previousEpisodeCount),
                          ]),
                        ]),
                      ),
                    ]),
                  ),
                ]),
              )
              .returning("id")
              .execute();

            newlyFlagged = updatedSegments.length;

            // Seasons whose change was more than growth stay recorded while the alert is open,
            // even when every segment on them was flagged already, so `clearGrownSeasonSegmentFlags`
            // never takes a later growth for the whole story.
            if (newlyFlagged > 0 || restructured.length > 0) {
              const openAlert = await trx
                .selectFrom("review_alerts")
                .select(["id", "details"])
                .where("media_id", "=", currentMedia.id)
                .where("alert_type", "=", REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW)
                .where("status", "=", "open")
                .orderBy("created_at", "desc")
                .executeTakeFirst();
              const openDetails = openAlert ? parseJsonObject(openAlert.details) : {};
              // `recordOpenReviewAlert` replaces details keys, so every season list is carried
              // over from the open alert: `clearGrownSeasonSegmentFlags` reads them all (#514).
              const unionSeasons = (previous: unknown, next: readonly number[]) =>
                Array.from(
                  new Set([
                    ...parseJsonArray<unknown>(previous).filter((s): s is number =>
                      Number.isInteger(s),
                    ),
                    ...next,
                  ]),
                ).sort((a, b) => a - b);
              const restructuredSeasons = unionSeasons(
                openDetails.restructuredSeasons,
                restructured,
              );
              const allChangedSeasons = unionSeasons(openDetails.changedSeasons, changedSeasons);
              // Growth since the alert opened: the earliest count known for each season.
              const grownBySeason = new Map<number, Record<string, unknown>>();
              for (const raw of parseJsonArray<unknown>(openDetails.grownSeasons)) {
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
                const entry = raw as Record<string, unknown>;
                if (Number.isInteger(entry.season))
                  grownBySeason.set(entry.season as number, entry);
              }
              for (const g of grown) {
                const prev = grownBySeason.get(g.season);
                grownBySeason.set(
                  g.season,
                  prev && typeof prev.previousEpisodeCount === "number"
                    ? {
                        ...g,
                        previousEpisodeCount: Math.min(
                          prev.previousEpisodeCount,
                          g.previousEpisodeCount,
                        ),
                      }
                    : { ...g },
                );
              }
              const grownSeasons = [...grownBySeason.values()].sort(
                (a, b) => (a.season as number) - (b.season as number),
              );
              if (newlyFlagged === 0) {
                if (openAlert) {
                  await trx
                    .updateTable("review_alerts")
                    .set({
                      details: JSON.stringify({
                        ...parseJsonObject(openAlert.details),
                        restructuredSeasons,
                      }),
                    })
                    .where("id", "=", openAlert.id)
                    .execute();
                }
              } else {
                await recordOpenReviewAlert(trx, {
                  alertType: REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW,
                  mediaId: currentMedia.id,
                  details: {
                    reason: "tmdb_season_structure_changed",
                    tmdbExternalKey: `tmdb:${item.tmdbType}:${item.tmdbId}`,
                    changedSeasons: allChangedSeasons,
                    grownSeasons,
                    restructuredSeasons,
                    flaggedSegmentCount: newlyFlagged,
                    detectedAt: now.toISOString(),
                  },
                  dedupeByMediaAndType: true,
                });
              }
            }
          }
        }

        return { refreshed: true, newlyFlagged };
      });

      if (txResult.refreshed) {
        refreshedCount += 1;
        flaggedSegmentCount += txResult.newlyFlagged;
      }
    }
  }

  const attempted = candidates.slice(0, attemptedCount);
  const leftOver = candidates.slice(attemptedCount);
  if (deadlineReached) {
    if (attempted.length === 0) {
      return unfinished(true);
    }
    // Resume where this run stopped: the next full-refresh page starts after the last item done,
    // and the Trakt backfill rotation only moves past backfill items actually processed.
    if (mode === "full_refresh") {
      nextFullRefreshCursor = attempted.at(-1)!.mediaId;
    }
    nextBackfillCursor =
      attempted.filter((entry) => entry.backfillOnly).at(-1)?.mediaId ?? prevBackfillCursor;
  }
  const cursorAdvanced = nextFullRefreshCursor === null;
  const targetDate = cursorAdvanced
    ? maxDateString(
        existingCursor?.last_synced_date ?? null,
        mode === "full_refresh" ? fullRefreshStartedOn : today,
      )
    : existingCursor!.last_synced_date;
  // Earlier failures stay listed until a run actually retries them (a later full-refresh page
  // does not), plus this run's failures.
  const attemptedIds = new Set(attempted.map((entry) => entry.tmdbId));
  const trackedIds = new Set(parsedTracked.map((entry) => entry.tmdbId));
  const nextRetryTmdbIds = [
    ...new Set([
      ...retryTmdbIds.filter((id) => trackedIds.has(id) && !attemptedIds.has(id)),
      ...failedTmdbIds,
      // Changed items the deadline cut off are retried like failures; a full refresh resumes by page.
      ...(mode === "changes"
        ? leftOver.filter((entry) => !entry.backfillOnly).map((entry) => entry.tmdbId)
        : []),
    ]),
  ];
  const lastSyncedDate = await upsertSyncState(
    db,
    syncKey,
    targetDate,
    {
      mode,
      startDate,
      endDate,
      gapDays,
      trackedCount: parsedTracked.length,
      candidateCount: candidates.length,
      refreshedCount,
      missingCount,
      flaggedSegmentCount,
      ...(nextRetryTmdbIds.length > 0 ? { retryTmdbIds: nextRetryTmdbIds } : {}),
      ...(nextFullRefreshCursor !== null
        ? { fullRefreshAfterMediaId: nextFullRefreshCursor, fullRefreshStartedOn }
        : {}),
      ...(traktBackfillEnabled
        ? {
            traktBackfillCount,
            traktBackfillAfterMediaId: mode === "full_refresh" ? null : nextBackfillCursor,
          }
        : prevBackfillCursor !== null
          ? { traktBackfillAfterMediaId: prevBackfillCursor }
          : {}),
      lastRunAt: now.toISOString(),
    },
    now,
  );

  return {
    mediaType,
    syncKey,
    mode,
    startDate,
    endDate,
    gapDays,
    trackedCount: parsedTracked.length,
    candidateCount: candidates.length,
    refreshedCount,
    missingCount,
    flaggedSegmentCount,
    cursorAdvanced,
    lastSyncedDate,
    ...(deadlineReached ? { deadlineReached: true as const } : {}),
  };
}

export async function runTmdbDailySync(
  db: Db,
  outbound: OutboundClient,
  options: RunTmdbDailySyncOptions = {},
): Promise<TmdbDailySyncResult> {
  const now = options.now ?? new Date();
  const today = formatUtcDate(now);
  const fullRefreshBatchSize = Math.max(
    1,
    options.fullRefreshBatchSize ?? DEFAULT_TMDB_FULL_REFRESH_BATCH_SIZE,
  );
  const maxChangesWindowDays = Math.max(
    1,
    options.maxChangesWindowDays ?? TMDB_CHANGES_MAX_WINDOW_DAYS,
  );
  const fullRefreshPageSize = Math.max(
    1,
    options.fullRefreshPageSize ?? DEFAULT_TMDB_FULL_REFRESH_PAGE_SIZE,
  );
  const gateway = options.tmdbGateway ?? createTmdbGateway(outbound, options.tmdbConfig);
  const traktBackfillEnabled =
    options.backfillMissingTrakt ?? isTraktSyncEnabled(options.tmdbConfig);
  const transientErrors: TmdbSyncTransientError[] = [];

  const movie = await syncSingleMediaType(
    db,
    gateway,
    "movie",
    today,
    now,
    fullRefreshBatchSize,
    fullRefreshPageSize,
    maxChangesWindowDays,
    traktBackfillEnabled,
    transientErrors,
    options.deadline,
  );

  const tv = await syncSingleMediaType(
    db,
    gateway,
    "tv",
    today,
    now,
    fullRefreshBatchSize,
    fullRefreshPageSize,
    maxChangesWindowDays,
    traktBackfillEnabled,
    transientErrors,
    options.deadline,
  );

  return {
    syncDate: today,
    movie,
    tv,
    transientErrors,
    deadlineReached: Boolean(movie.deadlineReached || tv.deadlineReached),
  };
}

export async function enqueueTmdbDailySyncIfDue(
  db: Db,
  options: EnqueueTmdbDailySyncOptions = {},
): Promise<EnqueueTmdbDailySyncResult> {
  const now = options.now ?? new Date();
  const syncDate = formatUtcDate(now);

  const trackedMedia = db
    .selectFrom("media")
    .innerJoin("associations as external_ids", "external_ids.media_id", "media.id")
    .where("external_ids.is_external_id", "=", true)
    .where("media.merged_into_media_id", "is", null)
    .where("external_ids.namespace", "=", "tmdb")
    .select("media.id");
  const tracked = await db
    .selectNoFrom((eb) => [
      eb.exists(trackedMedia.where("media.type", "=", "movie")).as("movie"),
      eb.exists(trackedMedia.where("media.type", "=", "tv")).as("tv"),
    ])
    .executeTakeFirstOrThrow();
  const requiredKeys: string[] = [];
  if (tracked.movie) requiredKeys.push(TMDB_SYNC_KEY_MOVIE);
  if (tracked.tv) requiredKeys.push(TMDB_SYNC_KEY_TV);

  if (requiredKeys.length === 0) {
    return {
      enqueued: false,
      reason: "no_tracked_media",
      syncDate,
    };
  }

  const cursorRows = await db
    .selectFrom("sync_state")
    .select(["sync_key", "last_synced_date"])
    .where("sync_key", "in", requiredKeys)
    .execute();

  const cursorByKey = new Map(cursorRows.map((row) => [row.sync_key, row.last_synced_date]));
  const allCaughtUp = requiredKeys.every((key) => {
    const last = cursorByKey.get(key);
    return last !== undefined && last >= syncDate;
  });

  if (allCaughtUp) {
    return {
      enqueued: false,
      reason: "already_synced_today",
      syncDate,
    };
  }

  const dedupeKey = `${TMDB_SYNC_JOB_TYPE}:${syncDate}`;
  const failedToday = await db
    .selectFrom("background_jobs")
    .select("id")
    .where("dedupe_key", "=", dedupeKey)
    .where("status", "=", "failed")
    .executeTakeFirst();

  if (failedToday) {
    return {
      enqueued: false,
      reason: "failed_today",
      syncDate,
    };
  }

  const enqueued = await enqueueJob(db, {
    jobType: TMDB_SYNC_JOB_TYPE,
    dedupeKey,
    payload: { syncDate },
    priority: options.priority ?? 0,
    runAfter: now,
    maxAttempts: options.maxAttempts ?? 5,
  });

  return {
    enqueued: enqueued.created,
    reason: enqueued.created ? "enqueued" : "already_active",
    syncDate,
    job: enqueued.job,
  };
}

export function createTmdbSyncJobHandler(
  options: CreateTmdbSyncJobHandlerOptions = {},
): JobHandler {
  return async (ctx) => {
    const summary = await runTmdbDailySync(ctx.db, ctx.outbound, {
      now: ctx.now,
      tmdbConfig: options.tmdbConfig,
      tmdbGateway: options.tmdbGateway,
      fullRefreshBatchSize: options.fullRefreshBatchSize,
      fullRefreshPageSize: options.fullRefreshPageSize,
      maxChangesWindowDays: options.maxChangesWindowDays,
      backfillMissingTrakt: options.backfillMissingTrakt,
      // Stop on our own before the platform kills the invocation; a kill loses the retry outcome.
      deadline: new Date(Date.now() + (options.maxDurationMs ?? DEFAULT_TMDB_SYNC_MAX_DURATION_MS)),
    });

    if (summary.transientErrors.length > 0 || summary.deadlineReached) {
      // Items written before the stop now match TMDB, so the next run skips their writes.
      return {
        status: "retry",
        errorMessage: [
          ...summary.transientErrors.map((err) => err.message),
          ...(summary.deadlineReached ? ["tmdb_sync stopped at its deadline"] : []),
        ].join("; "),
      };
    }

    return {
      status: "completed",
      result: {
        syncDate: summary.syncDate,
        movie: summary.movie,
        tv: summary.tv,
      },
    };
  };
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toReviewAlertRecord(row: Selectable<ReviewAlertsTable>): ReviewAlertRecord {
  return {
    id: row.id,
    alertType: row.alert_type,
    mediaId: row.media_id,
    associationId: row.association_id,
    status: row.status,
    details: parseJsonObject(row.details),
    createdAt: toIsoString(row.created_at),
    resolvedAt: row.resolved_at ? toIsoString(row.resolved_at) : null,
    resolvedByUserId: row.resolved_by_user_id,
  };
}

export async function listReviewAlerts(
  db: Db,
  options: ListReviewAlertsOptions = {},
): Promise<ListReviewAlertsResult> {
  const status = options.status ?? "open";
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);

  if (options.mediaId !== undefined && !isUuid(options.mediaId)) {
    throw new MediaSyncError("INVALID_MEDIA_ID", 400, "mediaId must be a valid UUID");
  }

  let rowsQuery = db.selectFrom("review_alerts").selectAll().where("status", "=", status);
  let countQuery = db
    .selectFrom("review_alerts")
    .select(sql<string>`count(*)`.as("count"))
    .where("status", "=", status);

  if (options.alertType) {
    rowsQuery = rowsQuery.where("alert_type", "=", options.alertType);
    countQuery = countQuery.where("alert_type", "=", options.alertType);
  }

  if (options.mediaId) {
    rowsQuery = rowsQuery.where("media_id", "=", options.mediaId);
    countQuery = countQuery.where("media_id", "=", options.mediaId);
  }

  const [rows, countRow] = await Promise.all([
    rowsQuery
      .orderBy("created_at", "desc")
      .orderBy("id", "asc")
      .limit(limit)
      .offset(offset)
      .execute(),
    countQuery.executeTakeFirstOrThrow(),
  ]);

  return {
    alerts: rows.map(toReviewAlertRecord),
    total: Number(countRow.count),
  };
}

export async function resolveReviewAlert(
  db: Db,
  input: ResolveReviewAlertInput,
): Promise<ReviewAlertRecord> {
  if (!isUuid(input.alertId)) {
    throw new MediaSyncError("INVALID_ALERT_ID", 400, "alertId must be a valid UUID");
  }

  const now = input.now ?? new Date();
  const updated = await db
    .updateTable("review_alerts")
    .set({
      status: "resolved",
      resolved_at: now,
      resolved_by_user_id: input.reviewerUserId,
    })
    .where("id", "=", input.alertId)
    .returningAll()
    .executeTakeFirst();

  if (!updated) {
    throw new MediaSyncError("ALERT_NOT_FOUND", 404, "Review alert not found");
  }

  return toReviewAlertRecord(updated);
}

export async function listNeedsReviewSegments(
  db: Db,
  options: ListNeedsReviewSegmentsOptions = {},
): Promise<ListNeedsReviewSegmentsResult> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);

  if (options.mediaId !== undefined && !isUuid(options.mediaId)) {
    throw new MediaSyncError("INVALID_MEDIA_ID", 400, "mediaId must be a valid UUID");
  }

  let rowsQuery = db
    .selectFrom("segments")
    .innerJoin("associations", "associations.id", "segments.association_id")
    .innerJoin("media", "media.id", "associations.media_id")
    .select([
      "segments.id as segment_id",
      "segments.association_id as association_id",
      "media.id as media_id",
      "media.title as media_title",
      "media.type as media_type",
      "media.baseline as media_baseline",
      "associations.namespace as namespace",
      "associations.native_id as native_id",
      "associations.variant_id as variant_id",
      "segments.season as season",
      "segments.episode_start as episode_start",
      "segments.episode_end as episode_end",
      "segments.target_episode_start as target_episode_start",
      "segments.baseline as baseline",
      "segments.non_linear as non_linear",
      "segments.needs_review as needs_review",
      "segments.updated_at as updated_at",
    ])
    .where("segments.needs_review", "=", true)
    .where("associations.status", "!=", "delisted")
    .where("media.merged_into_media_id", "is", null);

  let countQuery = db
    .selectFrom("segments")
    .innerJoin("associations", "associations.id", "segments.association_id")
    .innerJoin("media", "media.id", "associations.media_id")
    .select(sql<string>`count(*)`.as("count"))
    .where("segments.needs_review", "=", true)
    .where("associations.status", "!=", "delisted")
    .where("media.merged_into_media_id", "is", null);

  if (options.mediaId) {
    rowsQuery = rowsQuery.where("media.id", "=", options.mediaId);
    countQuery = countQuery.where("media.id", "=", options.mediaId);
  }

  const [rows, countRow] = await Promise.all([
    rowsQuery
      .orderBy("segments.updated_at", "desc")
      .orderBy("segments.season", "asc")
      .orderBy("segments.episode_start", "asc")
      .orderBy("segments.id", "asc")
      .limit(limit)
      .offset(offset)
      .execute(),
    countQuery.executeTakeFirstOrThrow(),
  ]);

  return {
    segments: rows.map((row) => ({
      segmentId: row.segment_id,
      associationId: row.association_id,
      mediaId: row.media_id,
      mediaTitle: row.media_title,
      mediaType: row.media_type,
      mediaBaseline: row.media_baseline,
      namespace: row.namespace,
      nativeId: row.native_id,
      variantId: row.variant_id,
      season: row.season,
      episodeStart: row.episode_start,
      episodeEnd: row.episode_end,
      targetEpisodeStart: row.target_episode_start,
      baseline: row.baseline,
      nonLinear: Boolean(row.non_linear),
      needsReview: Boolean(row.needs_review),
      updatedAt: toIsoString(row.updated_at),
    })),
    total: Number(countRow.count),
  };
}

async function acquireMergeAdvisoryLock(
  trx: Transaction<Database>,
  mediaId: string,
): Promise<void> {
  await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, mediaId);
}

interface LockedMediaSummary {
  id: string;
  type: MediaType;
  baseline: BaselineSource | null;
  title: string;
  merged_into_media_id: string | null;
}

async function resolveCanonicalMediaForUpdate(
  trx: Transaction<Database>,
  startMediaId: string,
  forbiddenId?: string,
): Promise<LockedMediaSummary | null> {
  let currentId = startMediaId;
  const visited = new Set<string>();

  for (let hop = 0; hop < 10; hop += 1) {
    if (visited.has(currentId)) {
      throw new MediaSyncError(
        "MERGE_CYCLE",
        409,
        "Detected a redirect cycle while resolving media",
      );
    }
    visited.add(currentId);

    if (forbiddenId && currentId === forbiddenId) {
      throw new MediaSyncError(
        "MERGE_CYCLE",
        409,
        "Merging these media would create a redirect cycle",
      );
    }

    const row = await trx
      .selectFrom("media")
      .select(["id", "type", "baseline", "title", "merged_into_media_id"])
      .where("id", "=", currentId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      return null;
    }

    if (!row.merged_into_media_id || row.merged_into_media_id === row.id) {
      return row;
    }

    currentId = row.merged_into_media_id;
  }

  throw new MediaSyncError("MERGE_CYCLE", 409, "Media redirect chain exceeded maximum depth");
}

async function loadSegmentsByAssociationIds(
  trx: Transaction<Database>,
  associationIds: readonly string[],
): Promise<Map<string, NormalizedSegment[]>> {
  const byAssoc = new Map<string, NormalizedSegment[]>();
  if (associationIds.length === 0) {
    return byAssoc;
  }

  const rows = await trx
    .selectFrom("segments")
    .select([
      "association_id",
      "season",
      "episode_start",
      "episode_end",
      "target_episode_start",
      "baseline",
      "non_linear",
      "needs_review",
    ])
    .where("association_id", "in", [...associationIds])
    .orderBy("season", "asc")
    .orderBy("episode_start", "asc")
    .orderBy("id", "asc")
    .execute();

  for (const row of rows) {
    const list = byAssoc.get(row.association_id) ?? [];
    list.push({
      season: row.season,
      episodeStart: row.episode_start,
      episodeEnd: row.episode_end,
      targetEpisodeStart: row.target_episode_start,
      baseline: row.baseline,
      nonLinear: Boolean(row.non_linear),
      needsReview: Boolean(row.needs_review),
    });
    byAssoc.set(row.association_id, list);
  }

  return byAssoc;
}

async function flagBaselineMismatchedSegments(
  trx: Transaction<Database>,
  mediaId: string,
  targetBaseline: BaselineSource | null,
  now: Date,
): Promise<number> {
  const assocRows = await trx
    .selectFrom("associations")
    .where("is_external_id", "=", false)
    .select("id")
    .where("media_id", "=", mediaId)
    .where("status", "!=", "delisted")
    .execute();

  if (assocRows.length === 0) {
    return 0;
  }

  const assocIds = assocRows.map((row) => row.id);
  let updateQuery = trx
    .updateTable("segments")
    .set({
      needs_review: true,
      updated_at: now,
    })
    .where("association_id", "in", assocIds)
    .where("needs_review", "=", false);

  if (targetBaseline !== null) {
    updateQuery = updateQuery.where("baseline", "!=", targetBaseline);
  }

  const flagged = await updateQuery.returning("id").execute();
  return flagged.length;
}

async function recordExternalIdConflictAlertInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    otherMediaId: string;
    namespace: ExternalIdNamespace;
    nativeId: string;
    blockReason: string;
    now: Date;
  },
): Promise<void> {
  const existing = await trx
    .selectFrom("review_alerts")
    .select("id")
    .where("alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
    .where("media_id", "=", input.mediaId)
    .where("status", "=", "open")
    .where((eb) => eb(eb.ref("details", "->>").key("namespace"), "=", input.namespace))
    .where((eb) => eb(eb.ref("details", "->>").key("nativeId"), "=", input.nativeId))
    .where((eb) => eb(eb.ref("details", "->>").key("otherMediaId"), "=", input.otherMediaId))
    .where((eb) => eb(eb.ref("details", "->>").key("source"), "=", "tmdb_sync"))
    .where(sql<boolean>`coalesce(details ->> 'claimantMediaId', media_id::text) = ${input.mediaId}`)
    .executeTakeFirst();

  if (existing) {
    return;
  }

  await trx
    .insertInto("review_alerts")
    .values({
      alert_type: REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT,
      media_id: input.mediaId,
      association_id: null,
      status: "open",
      details: JSON.stringify({
        namespace: input.namespace,
        nativeId: input.nativeId,
        claimantMediaId: input.mediaId,
        otherMediaId: input.otherMediaId,
        autoMergeBlockedReason: input.blockReason,
        autoMergeCheckedAt: input.now.toISOString(),
        source: "tmdb_sync",
      }),
    })
    .execute();
}

async function coalesceMediaDemandsInTx(
  trx: Transaction<Database>,
  input: {
    sourceMediaId: string;
    targetMediaId: string;
    now: Date;
  },
): Promise<void> {
  const sourceDemands = await trx
    .selectFrom("demands")
    .selectAll()
    .where("media_id", "=", input.sourceMediaId)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  for (const sd of sourceDemands) {
    let targetQuery = trx
      .selectFrom("demands")
      .selectAll()
      .where("media_id", "=", input.targetMediaId)
      .where("namespace_group", "=", sd.namespace_group)
      .forUpdate();
    targetQuery =
      sd.season === null
        ? targetQuery.where("season", "is", null)
        : targetQuery.where("season", "=", sd.season);

    const existingTarget = await targetQuery.executeTakeFirst();
    const isCovered = await isMediaDemandCoveredInTx(trx, {
      mediaId: input.targetMediaId,
      season: sd.season,
      namespaceGroup: sd.namespace_group,
    });

    if (existingTarget) {
      const nextStatus = isCovered
        ? "fulfilled"
        : existingTarget.status === "leased" &&
            existingTarget.lease_expires_at &&
            existingTarget.lease_expires_at > input.now
          ? "leased"
          : existingTarget.status === "open" ||
              sd.status === "open" ||
              existingTarget.status === "leased"
            ? "open"
            : existingTarget.status;
      const createdAt =
        new Date(existingTarget.created_at) <= new Date(sd.created_at)
          ? existingTarget.created_at
          : sd.created_at;
      const lastDemandedAt =
        new Date(existingTarget.last_demanded_at) >= new Date(sd.last_demanded_at)
          ? existingTarget.last_demanded_at
          : sd.last_demanded_at;
      const lastExploredAt =
        existingTarget.last_explored_at && sd.last_explored_at
          ? new Date(existingTarget.last_explored_at) >= new Date(sd.last_explored_at)
            ? existingTarget.last_explored_at
            : sd.last_explored_at
          : (existingTarget.last_explored_at ?? sd.last_explored_at);

      await trx
        .updateTable("demands")
        .set({
          demand_count: existingTarget.demand_count + sd.demand_count,
          not_found_count: Math.max(existingTarget.not_found_count, sd.not_found_count),
          status: nextStatus,
          created_at: createdAt,
          last_demanded_at: lastDemandedAt,
          last_explored_at: lastExploredAt,
          lease_expires_at: nextStatus === "leased" ? existingTarget.lease_expires_at : null,
          next_eligible_at:
            nextStatus === "open"
              ? new Date(existingTarget.next_eligible_at) <= new Date(sd.next_eligible_at)
                ? existingTarget.next_eligible_at
                : sd.next_eligible_at
              : existingTarget.next_eligible_at,
          updated_at: input.now,
        })
        .where("id", "=", existingTarget.id)
        .execute();

      await trx
        .updateTable("change_requests")
        .set({ demand_id: existingTarget.id, updated_at: input.now })
        .where("demand_id", "=", sd.id)
        .execute();

      await trx.deleteFrom("demands").where("id", "=", sd.id).execute();
    } else {
      await trx
        .updateTable("demands")
        .set({
          media_id: input.targetMediaId,
          status: isCovered ? "fulfilled" : sd.status,
          lease_expires_at: isCovered ? null : sd.lease_expires_at,
          updated_at: input.now,
        })
        .where("id", "=", sd.id)
        .execute();
    }
  }
}

/**
 * Unresolved change requests on the source still speak in the source's own coordinates: a
 * Douban/Bangumi entry's season 1. When the merge places that season on a target season, their
 * segments move with it (#213); when it doesn't, they keep the source's coordinates and say so in
 * `evidence.mediaMerge`, so nobody reads them as the target's season 1. Runs before the requests
 * are moved, so requests that already belonged to the target are untouched.
 *
 * A same-baseline target (two Douban entries) still moves them when the placement is another
 * season: a shared baseline is not a shared season. A `needs_review` request whose segments moved
 * goes back to `pending_evidence` with a fresh evidence check: its cached catalog evidence is the
 * merged entry's (its seasons, its namespace), and the review agent must judge the new segments
 * against the target's catalog, which the check fetches from the request's media. A check
 * already running on a moved request read it before the merge: it is fenced off and runs again.
 */
/**
 * Puts these `evidence_check` jobs, when leased, back in the queue under a new lease generation. A
 * check already running read the request before the caller rewrote it, and
 * `completeJobWithFencing` now discards its result; the job runs again on the request as it is.
 * The caller holds the job rows.
 */
async function supersedeEvidenceChecksInTx(
  trx: Transaction<Database>,
  jobIds: readonly string[],
  now: Date,
): Promise<void> {
  if (jobIds.length === 0) return;
  await trx
    .updateTable("background_jobs")
    .set({
      status: "pending",
      lease_generation: sql<number>`lease_generation + 1`,
      // The discarded run is not an attempt: refunded, so a check on its last attempt still runs.
      attempts: sql<number>`greatest(attempts - 1, 0)`,
      leased_at: null,
      lease_expires_at: null,
      run_after: now,
      updated_at: now,
    })
    .where("id", "in", [...jobIds])
    .where("status", "=", "leased")
    .execute();
}

interface RebaseMigratedChangeRequestsInput {
  sourceMediaId: string;
  sourceBaseline: BaselineSource | null;
  targetMediaId: string;
  targetBaseline: BaselineSource | null;
  placement: CatalogEntrySeasonPlacement | null;
  actorUserId: string | null;
  now: Date;
}

/** The source baseline whose season-1 requests the merge rewrites, or null when it rewrites none. */
function rebasedSourceBaseline(input: RebaseMigratedChangeRequestsInput): BaselineSource | null {
  const { sourceBaseline, targetBaseline, placement } = input;
  if (sourceBaseline !== "douban" && sourceBaseline !== "bangumi") return null;
  if (
    sourceBaseline === targetBaseline &&
    (placement === null ||
      (placement.season === 1 &&
        placement.rule !== "split_episodes" &&
        !boundsOpenEndAtEntryCount(placement) &&
        !placement.approved &&
        !placement.episodeOffset))
  ) {
    // Same baseline and the same season: the requests' coordinates are already the target's.
    // Split parts still rewrite them: the season becomes whole and non-linear (#225). So does an
    // episode offset: a 年番's own 1–52 are the target's 53–104 (#241). So does one episode more
    // in the target's season: an open end stops before it (#291).
    return null;
  }
  return sourceBaseline;
}

const inSeason1Of = (
  segments: readonly { season: number; baseline: string }[] | null,
  baseline: BaselineSource,
) => (segments ?? []).some((s) => s.season === 1 && s.baseline === baseline);

/**
 * Fences the evidence checks of the requests `rebaseMigratedChangeRequestsInTx` will rewrite, and
 * takes those requests' rows. Call it before the merge writes any change request row (the variant
 * remap included): a job's commit (`completeJobWithFencing`, then `changeRequestUnchangedInTx`)
 * takes its job row and then the request row, so the merge takes them in that order too.
 *
 * Every active check is held, `pending` ones included (#229): `claimDueJobs` skips locked rows, so
 * none is leased, run and committed while the merge holds its request. Otherwise its commit would
 * hold the job row and wait on the request row, while the merge, queueing the check again, waits on
 * the job row through the active dedupe index. A check leased before the merge is superseded.
 *
 * A check queued between taking the job rows and the request rows is held too when no one else
 * holds it. One that someone does (a worker committing it, now waiting on the request row) is left
 * alone and its request returned: the merge must not queue a check for it. That commit finds the
 * request changed and discards its result, and `enqueuePendingEvidenceChecks` queues a fresh check.
 */
async function fenceMigratedEvidenceChecksInTx(
  trx: Transaction<Database>,
  input: RebaseMigratedChangeRequestsInput,
): Promise<ReadonlySet<string>> {
  const baseline = rebasedSourceBaseline(input);
  if (!baseline) return new Set();
  const requestIds = (
    await trx
      .selectFrom("change_requests")
      .select(["id", "segments"])
      .where("media_id", "=", input.sourceMediaId)
      .where("status", "in", ["pending_evidence", "needs_review"])
      .execute()
  )
    .filter((r) => inSeason1Of(r.segments, baseline))
    .map((r) => r.id);
  if (requestIds.length === 0) return new Set();

  const requestIdByDedupeKey = new Map(
    requestIds.map((id) => [`${EVIDENCE_CHECK_JOB_TYPE}:${id}`, id]),
  );
  const activeChecks = () =>
    trx
      .selectFrom("background_jobs")
      .select(["id", "dedupe_key"])
      .where("job_type", "=", EVIDENCE_CHECK_JOB_TYPE)
      .where("dedupe_key", "in", [...requestIdByDedupeKey.keys()])
      .where("status", "in", ["pending", "leased"])
      .orderBy("id");

  // Job rows first: this waits for a check that is committing to finish.
  const held = await activeChecks().forUpdate().execute();
  // Then the request rows. From here on the sweep, which takes a request row before queueing its
  // check, can't queue one for them.
  await trx
    .selectFrom("change_requests")
    .select("id")
    .where("id", "in", requestIds)
    .orderBy("id")
    .forUpdate()
    .execute();
  // A check queued in between: taken without waiting, since its holder may be waiting on us.
  const late = await activeChecks().forUpdate().skipLocked().execute();
  const heldIds = new Set([...held, ...late].map((job) => job.id));
  const heldElsewhere = new Set<string>();
  for (const job of await activeChecks().execute()) {
    const requestId = job.dedupe_key ? requestIdByDedupeKey.get(job.dedupe_key) : undefined;
    if (!heldIds.has(job.id) && requestId) heldElsewhere.add(requestId);
  }

  await supersedeEvidenceChecksInTx(trx, [...heldIds], input.now);
  return heldElsewhere;
}

async function rebaseMigratedChangeRequestsInTx(
  trx: Transaction<Database>,
  input: RebaseMigratedChangeRequestsInput,
  checksHeldElsewhere: ReadonlySet<string>,
): Promise<number> {
  const { targetBaseline, placement } = input;
  const sourceBaseline = rebasedSourceBaseline(input);
  if (!sourceBaseline) return 0;

  // `fenceMigratedEvidenceChecksInTx` took their evidence checks' rows and then their own before
  // the merge wrote any request row: these are rows the merge already holds.
  const requests = (
    await trx
      .selectFrom("change_requests")
      .select(["id", "status", "segments", "evidence"])
      .where("media_id", "=", input.sourceMediaId)
      .where("status", "in", ["pending_evidence", "needs_review"])
      .forUpdate()
      .execute()
  ).filter((r) => inSeason1Of(r.segments, sourceBaseline));

  let count = 0;
  for (const request of requests) {
    const segments = request.segments ?? [];

    const rebased =
      placement && targetBaseline
        ? rebaseCatalogEntrySegments(segments, sourceBaseline, placement, targetBaseline)
        : null;
    const recheckEvidence = rebased !== null && request.status === "needs_review";
    const mediaMerge: JsonObject = {
      sourceMediaId: input.sourceMediaId,
      targetMediaId: input.targetMediaId,
      mergedAt: input.now.toISOString(),
      actorUserId: input.actorUserId,
      sourceBaseline,
      targetBaseline,
      seasonReassigned: rebased !== null,
      ...(rebased && placement
        ? {
            season: placement.season,
            rule: placement.rule,
            ...(placement.episodeOffset ? { episodeOffset: placement.episodeOffset } : {}),
            previousSegments: segments,
            note:
              placement.rule === "split_episodes"
                ? `Segments moved from the merged ${sourceBaseline} entry's own season 1 onto the whole of season ${placement.season} of the target's ${targetBaseline} baseline, non-linear: the target lists each of the entry's episodes in parts.`
                : sourceBaseline === targetBaseline
                  ? `Segments moved from the merged ${sourceBaseline} entry's own season 1 onto season ${placement.season} of the target, which uses the same ${targetBaseline} baseline: the shared baseline does not make the entry the target's season 1.`
                  : `Segments moved from the merged ${sourceBaseline} entry's own season 1 onto season ${placement.season} of the target's ${targetBaseline} baseline.`,
            ...(recheckEvidence
              ? {
                  evidenceRechecked: true,
                  previousStatus: request.status,
                }
              : {}),
          }
        : {
            note: `Segments are still in the merged ${sourceBaseline} entry's own coordinates (its season 1), not the target's season 1: the merge could not place that entry on a target season.`,
          }),
    };

    // The merged entry's catalog evidence no longer describes the request's coordinates.
    const { catalog: _staleCatalog, ...keptEvidence } = request.evidence ?? {};
    const evidence: JsonObject = recheckEvidence
      ? { ...keptEvidence, mediaMerge, evidenceRequeuedAt: input.now.toISOString() }
      : { ...request.evidence, mediaMerge };

    await trx
      .updateTable("change_requests")
      .set({
        ...(rebased ? { segments: JSON.stringify(rebased) } : {}),
        ...(recheckEvidence
          ? { status: "pending_evidence", conflict_reason: null, decision_reason: null }
          : {}),
        evidence: JSON.stringify(evidence),
        updated_at: input.now,
      })
      .where("id", "=", request.id)
      .execute();
    // A check that read the request before the merge was fenced: it runs again on the request as it
    // is now. The merge holds the request's active check, so this returns it without waiting; one
    // that a committing worker holds is left to discard its result (see the fence).
    if (
      (recheckEvidence || request.status === "pending_evidence") &&
      !checksHeldElsewhere.has(request.id)
    ) {
      await enqueueJob(trx, {
        jobType: EVIDENCE_CHECK_JOB_TYPE,
        payload: { changeRequestId: request.id },
        dedupeKey: `${EVIDENCE_CHECK_JOB_TYPE}:${request.id}`,
        runAfter: input.now,
      });
    }
    count += 1;
  }
  return count;
}

/**
 * Moves a Douban/Bangumi entry's own season-1 segments onto `placement` in the target's baseline,
 * as a merge places them (#201, #211, #225, #241).
 */
async function placeCatalogEntrySegmentsInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    sourceBaseline: BaselineSource;
    targetBaseline: BaselineSource;
    placement: CatalogEntrySeasonPlacement;
    targetSeasons: readonly SeasonSnapshot[];
    now: Date;
  },
): Promise<void> {
  const { placement } = input;
  const entrySeason = placement.season;
  // Split parts (#225): no one-to-one positions. A segment covering the whole entry covers the
  // whole season; one covering part of it keeps its range, non-linear and flagged for review.
  const split = placement.rule === "split_episodes" ? placement : null;
  const wholeEntry = sql<boolean>`episode_start = 1 and (episode_end is null or episode_end >= ${
    split?.entryEpisodes ?? 0
  })`;
  const splitSet = {
    episode_start: sql<number>`case when ${wholeEntry} then 1 else episode_start end`,
    episode_end: sql<number | null>`case when ${wholeEntry} then null else episode_end end`,
    target_episode_start: sql<number>`case when ${wholeEntry} then 1 else target_episode_start end`,
    non_linear: true,
    needs_review: sql<boolean>`case when ${wholeEntry} then needs_review else true end`,
  };
  // A 年番 numbered on in the target's season (#241): its episodes shift, an open end stopping at
  // the entry's last episode; flagged unless the whole run is within the season's known count.
  const offset = placement.episodeOffset ?? 0;
  const targetCount = input.targetSeasons.find((s) => s.season === entrySeason)?.episodeCount ?? 0;
  const shiftedEnd =
    placement.entryEpisodes !== undefined
      ? sql<number | null>`coalesce(episode_end, ${placement.entryEpisodes}) + ${offset}`
      : sql<number | null>`episode_end + ${offset}`;
  const offsetSet = {
    episode_start: sql<number>`episode_start + ${offset}`,
    episode_end: shiftedEnd,
    needs_review:
      targetCount > 0
        ? sql<boolean>`case when ${shiftedEnd} <= ${targetCount} then needs_review else true end`
        : true,
  };
  // One episode more in the target's season (#291), or a 年番1 the later parts are numbered on
  // after (#317): the entry is its E1–E(N), so an open end stops at the entry's last episode.
  // One episode fewer in the target's season (#386) as well; its last episode runs past the
  // season's count, so its positions stay flagged for review.
  const trailing =
    boundsOpenEndAtEntryCount(placement) && placement.entryEpisodes !== undefined
      ? {
          episode_end: sql<number | null>`coalesce(episode_end, ${placement.entryEpisodes})`,
          ...(placement.rule === "one_episode_fewer" ? { needs_review: true } : {}),
        }
      : {};
  await trx
    .updateTable("segments")
    .set({
      season: entrySeason,
      baseline: input.targetBaseline,
      ...(split ? splitSet : {}),
      ...(offset > 0 ? offsetSet : {}),
      ...trailing,
      updated_at: input.now,
    })
    .where("season", "=", 1)
    .where("baseline", "=", input.sourceBaseline)
    .where("association_id", "in", (eb) =>
      eb
        .selectFrom("associations")
        .select("id")
        .where("media_id", "=", input.mediaId)
        .where("is_external_id", "=", false),
    )
    .execute();
}

/**
 * Moves the source's own season-1 segments where an approved change request puts their episodes
 * (#540). Unlike a move of the whole season, it may cut a collection's segment or leave out an
 * episode the request maps nowhere, so each association it cuts gets a revision.
 */
async function placeApprovedEntrySegmentsInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    sourceBaseline: BaselineSource;
    targetBaseline: BaselineSource;
    placement: CatalogEntrySeasonPlacement;
    actorUserId: string | null;
    reason: string;
    now: Date;
  },
): Promise<void> {
  const associations = await trx
    .selectFrom("associations")
    .select(["id", "variant_id", "status"])
    .where("media_id", "=", input.mediaId)
    .where("is_external_id", "=", false)
    .where("status", "!=", "delisted")
    .orderBy("id")
    .execute();
  const segmentsByAssoc = await loadSegmentsByAssociationIds(
    trx,
    associations.map((a) => a.id),
  );
  for (const association of associations) {
    const before = segmentsByAssoc.get(association.id) ?? [];
    if (before.length === 0) continue;
    const after = rebaseCatalogEntrySegments(
      before,
      input.sourceBaseline,
      input.placement,
      input.targetBaseline,
    );
    // The eligibility check refuses such a merge: no segments would mean the whole series.
    if (after.length === 0)
      throw new MediaSyncError(
        "SEGMENT_OVERLAP",
        409,
        `The approved segments leave association ${association.id} unmapped`,
      );
    await trx.deleteFrom("segments").where("association_id", "=", association.id).execute();
    await trx
      .insertInto("segments")
      .values(
        after.map((seg) => ({
          association_id: association.id,
          season: seg.season,
          episode_start: seg.episodeStart,
          episode_end: seg.episodeEnd,
          target_episode_start: seg.targetEpisodeStart,
          baseline: seg.baseline,
          non_linear: seg.nonLinear,
          needs_review: seg.needsReview,
        })),
      )
      .execute();
    const length = (s: { episodeStart: number; episodeEnd: number | null }) =>
      s.episodeEnd === null ? null : s.episodeEnd - s.episodeStart;
    const cut =
      after.length !== before.length || after.some((s, i) => length(s) !== length(before[i]!));
    if (!cut) continue;
    const latest = await trx
      .selectFrom("association_revisions")
      .select(sql<number | null>`max(revision_number)`.as("max_rev"))
      .where("association_id", "=", association.id)
      .executeTakeFirst();
    const revision = await trx
      .insertInto("association_revisions")
      .values({
        association_id: association.id,
        revision_number: (latest?.max_rev ?? 0) + 1,
        change_request_id: null,
        variant_id: association.variant_id,
        status: association.status,
        segments: JSON.stringify(after),
        actor_user_id: input.actorUserId,
        reason: `${input.reason}; approved_segments: S${input.placement.season}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("associations")
      .set({ current_revision_id: revision.id, updated_at: input.now })
      .where("id", "=", association.id)
      .execute();
  }
}

/**
 * The target's own Douban/Bangumi entry, open-ended on the season a 年番 is numbered on in, stops
 * at its own last episode before the 年番 lands after it (#249): see
 * `boundedTargetCatalogEntryEnd`, which the merge eligibility check applies too.
 */
async function boundTargetCatalogEntrySegmentsInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    baseline: BaselineSource | null;
    placement: CatalogEntrySeasonPlacement;
    now: Date;
  },
): Promise<void> {
  const rows = await trx
    .selectFrom("segments")
    .innerJoin("associations", "associations.id", "segments.association_id")
    .select([
      "segments.id",
      "associations.namespace",
      "associations.episode_count",
      "segments.season",
      "segments.baseline",
      "segments.episode_start",
      "segments.episode_end",
      "segments.target_episode_start",
      "segments.non_linear",
    ])
    .where("associations.media_id", "=", input.mediaId)
    .where("associations.is_external_id", "=", false)
    .where("segments.season", "=", input.placement.season)
    .where("segments.episode_end", "is", null)
    .execute();
  for (const row of rows) {
    if (!isCatalogNamespace(row.namespace)) continue;
    const end = boundedTargetCatalogEntryEnd(
      {
        season: row.season,
        baseline: row.baseline,
        episodeStart: row.episode_start,
        episodeEnd: row.episode_end,
        targetEpisodeStart: row.target_episode_start,
        nonLinear: Boolean(row.non_linear),
      },
      row.episode_count,
      input.placement,
      input.baseline,
    );
    if (end === null) continue;
    await trx
      .updateTable("segments")
      .set({ episode_end: end, updated_at: input.now })
      .where("id", "=", row.id)
      .execute();
  }
}

type DisplacedSeedRow = { id: string; variant_id: string | null };

/**
 * Locks the seeds the merge eligibility check chose to delist (#317) and checks each still is one:
 * an unconfirmed, unlocked catalog entry on the target. The seed check confirms seeds without the
 * merge locks, so one may have been confirmed since the eligibility check left it out; the merge
 * must not then go on past a confirmed entry it never compared. Any change aborts the merge with
 * `DISPLACED_SEED_CHANGED`, before it writes anything, for the caller to check again later. Call
 * with the media rows already locked (media row, then its associations: #251).
 */
async function lockDisplacedSeedsInTx(
  trx: Transaction<Database>,
  mediaId: string,
  associationIds: readonly string[],
): Promise<DisplacedSeedRow[]> {
  const ids = [...new Set(associationIds)];
  if (ids.length === 0) return [];
  const rows = await trx
    .selectFrom("associations")
    .select(["id", "media_id", "namespace", "variant_id", "status", "locked", "is_external_id"])
    .where("id", "in", ids)
    .orderBy("id")
    .forUpdate()
    .execute();
  const changed = ids.filter((id) => {
    const row = rows.find((r) => r.id === id);
    return (
      !row ||
      row.media_id !== mediaId ||
      row.is_external_id ||
      row.status !== "seed_unconfirmed" ||
      row.locked ||
      !isCatalogNamespace(row.namespace)
    );
  });
  if (changed.length > 0)
    throw new MediaSyncError(
      "DISPLACED_SEED_CHANGED",
      409,
      `Seed associations changed since the merge was checked: ${changed.join(", ")}`,
    );
  return rows;
}

/**
 * Delists the target's unconfirmed seed catalog entries that the entry merged in contradicts
 * (#317), as `lockDisplacedSeedsInTx` locked and checked them. Not a silent delete: the row stays,
 * delisted, and a new revision records the merge it gave way to; its earlier revisions keep its
 * segments.
 */
async function delistDisplacedSeedsInTx(
  trx: Transaction<Database>,
  input: {
    rows: readonly DisplacedSeedRow[];
    sourceMediaId: string;
    actorUserId: string | null;
    now: Date;
  },
): Promise<void> {
  for (const row of input.rows) {
    await trx.deleteFrom("segments").where("association_id", "=", row.id).execute();
    const maxRevRow = await trx
      .selectFrom("association_revisions")
      .select(sql<number | null>`max(revision_number)`.as("max_rev"))
      .where("association_id", "=", row.id)
      .executeTakeFirst();
    const rev = await trx
      .insertInto("association_revisions")
      .values({
        association_id: row.id,
        revision_number: (maxRevRow?.max_rev ?? 0) + 1,
        change_request_id: null,
        variant_id: row.variant_id,
        status: "delisted",
        segments: JSON.stringify([]),
        actor_user_id: input.actorUserId,
        reason: `media_merge_displaced_unconfirmed_seed:${input.sourceMediaId}`,
        created_at: input.now,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("associations")
      .set({ status: "delisted", current_revision_id: rev.id, updated_at: input.now })
      .where("id", "=", row.id)
      .execute();
    // Its failed seed check has nothing left to wait for.
    await trx
      .updateTable("review_alerts")
      .set({ status: "resolved", resolved_at: input.now, resolved_by_user_id: input.actorUserId })
      .where("association_id", "=", row.id)
      .where("alert_type", "=", REVIEW_ALERT_TYPES.SEED_EVIDENCE_FAILED)
      .where("status", "=", "open")
      .execute();
  }
}

/**
 * A Douban/Bangumi entry's media that took the TMDB ID of the series it is a 年番 of, when no
 * other media held it (#241): its own season 1 is `season` of that series from `firstEpisode`.
 * Places its segments and pending requests there in TMDB coordinates, as a merge into the series
 * would, and takes the series' TMDB season structure, so the next TMDB refresh finds them placed.
 * Media with a locked association is left as it is (false). Call in the transaction that writes the
 * ID, with the media row locked.
 */
export async function placeCatalogEntryOnOwnTmdbSeriesInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    season: number;
    firstEpisode: number;
    /** The series' season structure, as TMDB lists it. */
    tmdbSeasons: readonly SeasonSnapshot[];
    actorUserId: string | null;
    now: Date;
  },
): Promise<boolean> {
  const media = await trx
    .selectFrom("media")
    .select(["id", "baseline", "seasons", "title"])
    .where("id", "=", input.mediaId)
    .executeTakeFirst();
  if (!media) return false;
  const requested = requestedCatalogEntrySeason(
    { baseline: media.baseline, seasons: parseMediaSeasonsJson(media.seasons), title: media.title },
    { baseline: "tmdb", seasons: input.tmdbSeasons },
    input.season,
    input.firstEpisode,
  );
  if (!requested.ok) return false;
  return moveOwnCatalogEntryOntoTmdbSeriesInTx(trx, {
    media,
    placement: requested.placement,
    tmdbSeasons: input.tmdbSeasons,
    actorUserId: input.actorUserId,
    now: input.now,
  });
}

/**
 * Media built from one later season's Douban/Bangumi entry that took its whole series' TMDB ID,
 * when no other media held it (#386): 「干杯酒吧 第九季」 took tv:141. Its own season 1 is the
 * season `placeOwnCatalogEntryOnTmdbSeries` finds by its title, TMDB season name, or year and
 * count; its segments and pending requests move there in TMDB coordinates and it takes the series'
 * season structure, as `placeCatalogEntryOnOwnTmdbSeriesInTx` does for a 年番. Otherwise the entry
 * stays the series' `season 1` and blocks the series' real season-1 entry from merging in. An entry
 * placed on season 1, or nowhere, or on media with a locked association, is left as it is. Call in the transaction that writes the ID,
 * with the media row locked.
 */
export async function placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    /** The series' season structure, season names and titles, as TMDB lists them. */
    tmdb: TmdbSeasonStructure;
    /**
     * The placement the caller already decided from the entry as the catalog lists it now, over
     * the media's stored season (whose episode count may be stale): the season re-check's
     * premiere (ADR 0009).
     */
    placement?: CatalogEntrySeasonPlacement;
    actorUserId: string | null;
    now: Date;
  },
): Promise<CatalogEntrySeasonPlacement | null> {
  const media = await trx
    .selectFrom("media")
    .select(["id", "type", "baseline", "seasons", "title", "original_title"])
    .where("id", "=", input.mediaId)
    .executeTakeFirst();
  if (!media || media.type !== "tv") return null;
  const { tmdb } = input;
  const side = {
    baseline: media.baseline,
    seasons: parseMediaSeasonsJson(media.seasons),
    title: media.title,
    // An original title naming another season leaves the entry where it is.
    originalTitle: media.original_title,
  };
  // Its premiere on the series decides first, a refusal included (ADR 0009). The media has just
  // taken the series' TMDB ID, confirmed, in this transaction.
  const premiere = input.placement ? undefined : tmdb.entryPremieres?.[media.id];
  const tmdbNames = tmdb.seasonNames
    ? { names: tmdb.seasonNames, seriesTitles: tmdb.titles ?? [] }
    : null;
  const byPremiere = premiere
    ? placeCatalogEntryByPremiere(side, tmdb.seasons, premiere, tmdbNames)
    : null;
  if (byPremiere && "refused" in byPremiere) return null;
  const placement =
    input.placement ??
    byPremiere?.placement ??
    placeOwnCatalogEntryOnTmdbSeries(
      side,
      tmdb.seasons,
      tmdbNames,
      // The media has just taken the series' TMDB ID, confirmed, in this transaction (#435).
      true,
    );
  if (!placement || placement.season <= 1) return null;
  const moved = await moveOwnCatalogEntryOntoTmdbSeriesInTx(trx, {
    media,
    placement,
    tmdbSeasons: tmdb.seasons,
    actorUserId: input.actorUserId,
    now: input.now,
  });
  return moved ? placement : null;
}

/**
 * Moves media's own catalog entry onto `placement` of its TMDB series and takes its seasons. A
 * locked association on the media is never moved automatically, as a merge (`locked_association`)
 * and catalog_season_recheck (`refuseLocked`) refuse it: the media then keeps its coordinates and
 * baseline, and false is returned.
 */
async function moveOwnCatalogEntryOntoTmdbSeriesInTx(
  trx: Transaction<Database>,
  input: {
    media: { id: string; baseline: BaselineSource | null };
    placement: CatalogEntrySeasonPlacement;
    tmdbSeasons: readonly SeasonSnapshot[];
    actorUserId: string | null;
    now: Date;
  },
): Promise<boolean> {
  const { media } = input;
  const locked = await trx
    .selectFrom("associations")
    .select("id")
    .where("media_id", "=", media.id)
    .where("is_external_id", "=", false)
    .where("locked", "=", true)
    .executeTakeFirst();
  if (locked) return false;
  const rebaseInput: RebaseMigratedChangeRequestsInput = {
    sourceMediaId: media.id,
    sourceBaseline: media.baseline,
    targetMediaId: media.id,
    targetBaseline: "tmdb",
    placement: input.placement,
    actorUserId: input.actorUserId,
    now: input.now,
  };
  // The same lock order as a merge: job rows, then request rows, before any request is written.
  const checksHeldElsewhere = await fenceMigratedEvidenceChecksInTx(trx, rebaseInput);
  await placeCatalogEntrySegmentsInTx(trx, {
    mediaId: media.id,
    sourceBaseline: media.baseline!,
    targetBaseline: "tmdb",
    placement: input.placement,
    targetSeasons: input.tmdbSeasons,
    now: input.now,
  });
  await rebaseMigratedChangeRequestsInTx(trx, rebaseInput, checksHeldElsewhere);
  await trx
    .updateTable("media")
    .set({
      baseline: "tmdb",
      seasons: JSON.stringify(input.tmdbSeasons),
      updated_at: input.now,
    })
    .where("id", "=", media.id)
    .execute();
  return true;
}

/**
 * Merges the source media into the target's canonical media.
 *
 * Lock order. Every step takes its locks in this order, so the merge can't deadlock with another
 * merge, a sync or a job commit:
 *
 * 1. `MEDIA_MERGE` advisory locks on both media ids, sorted, then on the canonical target when the
 *    target redirects: two merges touching the same media queue up instead of crossing;
 * 2. media rows: the source, then the target's redirect chain;
 * 3. the active `evidence_check` job rows, `pending` and `leased`, of the change requests the merge
 *    rewrites (#229);
 * 4. those change request rows. An evidence check's commit takes its job row and then its request
 *    row (`completeJobWithFencing`, `changeRequestUnchangedInTx`): the same order, so neither side
 *    holds what the other is waiting for. A commit that may approve takes the request's media's
 *    merge lock before both (`JobExecutionOutcome.lockFirst`), as in step 1 (#254);
 * 5. everything else the merge moves: external ids, segments, variants, associations and their
 *    revisions, the source's other change requests (variant remap, media), review corrections,
 *    platform checks, demands, review alerts.
 *
 * After step 4 the merge waits on no job row another transaction may hold: the checks it queues
 * again are the ones it took in step 3 (see `fenceMigratedEvidenceChecksInTx`). A job committing on
 * a request taken in step 5 waits for the merge, which doesn't wait for it.
 */
export async function mergeMediaInTx(
  trx: Transaction<Database>,
  input: MergeMediaInput,
): Promise<MergeMediaResult> {
  if (!isUuid(input.sourceMediaId) || !isUuid(input.targetMediaId)) {
    throw new MediaSyncError(
      "INVALID_MEDIA_ID",
      400,
      "sourceMediaId and targetMediaId must be valid UUIDs",
    );
  }

  if (input.sourceMediaId === input.targetMediaId) {
    throw new MediaSyncError("MERGE_SELF_NOT_ALLOWED", 400, "Cannot merge a media into itself");
  }

  const requestedSeason = input.targetSeason ?? null;
  if (requestedSeason !== null && (!Number.isInteger(requestedSeason) || requestedSeason < 0)) {
    throw new MediaSyncError(
      "INVALID_TARGET_SEASON",
      400,
      "targetSeason must be a non-negative integer",
    );
  }

  const requestedEpisodeStart = input.targetEpisodeStart ?? null;
  if (
    requestedEpisodeStart !== null &&
    (!Number.isInteger(requestedEpisodeStart) || requestedEpisodeStart < 1)
  ) {
    throw new MediaSyncError(
      "INVALID_TARGET_EPISODE_START",
      400,
      "targetEpisodeStart must be an integer >= 1",
    );
  }
  if (requestedEpisodeStart !== null && requestedSeason === null) {
    throw new MediaSyncError(
      "TARGET_SEASON_REQUIRED",
      400,
      "targetEpisodeStart needs targetSeason: it is an episode of that season",
    );
  }

  const now = input.now ?? new Date();
  let reason = input.reason?.trim() || null;

  // Lock order step 1 (see above): sorted, so concurrent merges never cross.
  for (const id of [input.sourceMediaId, input.targetMediaId].sort()) {
    await acquireMergeAdvisoryLock(trx, id);
  }

  const source = await trx
    .selectFrom("media")
    .select(["id", "type", "baseline", "title", "original_title", "year", "merged_into_media_id"])
    .where("id", "=", input.sourceMediaId)
    .forUpdate()
    .executeTakeFirst();

  if (!source) {
    throw new MediaSyncError(
      "MEDIA_NOT_FOUND",
      404,
      `Source media not found: ${input.sourceMediaId}`,
    );
  }

  const canonicalTarget = await resolveCanonicalMediaForUpdate(trx, input.targetMediaId, source.id);
  if (!canonicalTarget) {
    throw new MediaSyncError(
      "MEDIA_NOT_FOUND",
      404,
      `Target media not found: ${input.targetMediaId}`,
    );
  }

  if (canonicalTarget.id !== input.targetMediaId) {
    await acquireMergeAdvisoryLock(trx, canonicalTarget.id);
  }

  if (source.merged_into_media_id !== null) {
    if (source.merged_into_media_id === canonicalTarget.id) {
      await trx
        .updateTable("media")
        .set({ merged_into_media_id: canonicalTarget.id, updated_at: now })
        .where("merged_into_media_id", "=", source.id)
        .execute();

      return {
        sourceMediaId: source.id,
        targetMediaId: canonicalTarget.id,
        movedExternalIdCount: 0,
        movedVariantCount: 0,
        movedAssociationCount: 0,
        flaggedSegmentCount: 0,
        resolvedAlertCount: 0,
        alreadyMerged: true,
        reassignedSeason: null,
        migratedChangeRequestCount: 0,
      };
    }

    throw new MediaSyncError(
      "MEDIA_ALREADY_MERGED",
      409,
      `Source media ${source.id} is already merged into ${source.merged_into_media_id}`,
    );
  }

  // Before any write: the seeds to delist must still be what the eligibility check saw (#317).
  const displacedSeeds = await lockDisplacedSeedsInTx(
    trx,
    canonicalTarget.id,
    input.displacedSeedAssociationIds ?? [],
  );

  // A single-season Douban/Bangumi media's own season 1 is one season of the target (#201, #211).
  const seasonRows = await trx
    .selectFrom("media")
    .select(["id", "original_title", "seasons"])
    .where("id", "in", [source.id, canonicalTarget.id])
    .execute();
  const seasonsOf = (id: string) =>
    parseMediaSeasonsJson(seasonRows.find((row) => row.id === id)?.seasons);
  const sourceSide = {
    baseline: source.baseline,
    seasons: seasonsOf(source.id),
    title: source.title,
    originalTitle: source.original_title,
    sharesSeriesExternalId: input.sharesSeriesExternalId === true,
    matchedSeriesId: input.matchedSeriesId === true,
  };
  const tmdbIds = input.targetTmdbSeasons
    ? await trx
        .selectFrom("associations")
        .select(["namespace", "native_id as nativeId", "status"])
        .where("media_id", "=", canonicalTarget.id)
        .where("is_external_id", "=", true)
        .where("namespace", "=", "tmdb")
        .execute()
    : [];
  const tmdbSeasons = heldTmdbSeasons(tmdbIds, input.targetTmdbSeasons);
  // The target's own entry, confirmed on a later season of the series it holds (#543): the target
  // moves onto TMDB's numbering and baseline, as the eligibility check moved it.
  const ownTargetBaseline = canonicalTarget.baseline;
  const ownTargetSeasons = seasonsOf(canonicalTarget.id);
  const heldEntryPlacement =
    tmdbSeasons &&
    isCatalogEntrySource(sourceSide, { baseline: ownTargetBaseline, seasons: ownTargetSeasons })
      ? (ownEntryOnHeldSeries(
          {
            baseline: ownTargetBaseline,
            seasons: ownTargetSeasons,
            associations:
              (await loadMediaMergeCandidateSnapshotInTx(trx, canonicalTarget.id))?.associations ??
              [],
          },
          tmdbSeasons,
        )?.placement ?? null)
      : null;
  if (heldEntryPlacement) canonicalTarget.baseline = "tmdb";
  // The target's catalog entries already in parts tell the eligibility check's placement (#338).
  const targetEntrySegments = await trx
    .selectFrom("segments")
    .innerJoin("associations", "associations.id", "segments.association_id")
    .select([
      "associations.namespace",
      "segments.season",
      "segments.episode_start",
      "segments.episode_end",
      "segments.target_episode_start",
      "segments.baseline",
      "segments.non_linear",
      "segments.needs_review",
    ])
    .where("associations.media_id", "=", canonicalTarget.id)
    .where("associations.is_external_id", "=", false)
    .where("associations.status", "in", ["confirmed", "seed_unconfirmed"])
    .where("segments.non_linear", "=", true)
    .execute();
  const targetSeasons = heldEntryPlacement ? [...tmdbSeasons!] : ownTargetSeasons;
  const targetSide = {
    baseline: canonicalTarget.baseline,
    seasons: targetSeasons,
    title: canonicalTarget.title,
    countsInParts: holdsCatalogEntryInParts(
      targetEntrySegments.map((row) => ({
        namespace: row.namespace,
        segments: [
          {
            season: row.season,
            episodeStart: row.episode_start,
            episodeEnd: row.episode_end,
            targetEpisodeStart: row.target_episode_start,
            baseline: row.baseline,
            nonLinear: Boolean(row.non_linear),
            needsReview: Boolean(row.needs_review),
          },
        ],
      })),
      canonicalTarget.baseline,
      targetSeasons,
    ),
  };
  let placement: CatalogEntrySeasonPlacement | null;
  // TMDB's seasons, when the placement needs the ones the target doesn't list yet (#262).
  let adoptedSeasons: readonly SeasonSnapshot[] | null = null;
  // Where the target's own entry moves first, when it is itself one later season (#272).
  let targetPlacement: CatalogEntrySeasonPlacement | null = null;
  if (requestedSeason !== null) {
    const requested = requestedCatalogEntrySeason(
      sourceSide,
      targetSide,
      requestedSeason,
      requestedEpisodeStart,
    );
    if (!requested.ok) {
      throw requested.reason === "season_not_in_target"
        ? new MediaSyncError(
            "INVALID_TARGET_SEASON",
            400,
            `Target media ${canonicalTarget.id} has no season ${requestedSeason}`,
          )
        : requested.reason === "episode_start_outside_season"
          ? new MediaSyncError(
              "INVALID_TARGET_EPISODE_START",
              400,
              `Season ${requestedSeason} of target media ${canonicalTarget.id} has fewer than ${requestedEpisodeStart} episodes`,
            )
          : new MediaSyncError(
              "TARGET_SEASON_NOT_APPLICABLE",
              409,
              "targetSeason applies only to media built from one Douban/Bangumi entry (its own season 1) merging into media with a baseline",
            );
    }
    placement = requested.placement;
  } else if (input.approvedEntryPlacement) {
    ({ placement, seasons: adoptedSeasons } = input.approvedEntryPlacement);
  } else {
    const placed = placeCatalogEntrySeasonWithTmdb(
      // A season split into segments (#511) is placed only on the TMDB series the target holds.
      {
        ...sourceSide,
        sharesSeriesExternalId: sourceSide.sharesSeriesExternalId && !!tmdbSeasons,
        matchedSeriesId: sourceSide.matchedSeriesId && !!tmdbSeasons,
      },
      targetSide,
      tmdbSeasons,
      heldTmdbSeasonNames(tmdbIds, input.targetTmdbSeasons),
      heldEntryPremiere(
        tmdbIds,
        input.targetTmdbSeasons,
        source.id,
        input.targetTmdbSeasons?.entryPremieres?.[source.id]?.seasonHolder
          ? await loadMediaMergeCandidateSnapshotInTx(trx, canonicalTarget.id)
          : null,
      ),
    );
    // A refused premiere places nothing (ADR 0009); the eligibility check stops such a merge first.
    placement = placed.placement;
    adoptedSeasons = placed.seasons;
    targetPlacement = placed.targetPlacement;
  }

  if (heldEntryPlacement) {
    if (placement === null)
      throw new MediaSyncError(
        "TARGET_SEASON_NOT_APPLICABLE",
        409,
        `Source media ${source.id} is on no season of the TMDB series target ${canonicalTarget.id} holds`,
      );
    adoptedSeasons ??= tmdbSeasons;
    targetPlacement = heldEntryPlacement;
  }

  // The revisions say which premiere placed the entry (ADR 0009).
  if (placement?.premiere)
    reason =
      `${reason ?? "media_merge"}; premiere_date: ${placement.premiere.date} is S${placement.season}` +
      ` E1 (TMDB ${placement.premiere.airDate}), ${placement.rule}`;

  // Lock order steps 3 and 4: job rows, then request rows, before any request is written. The
  // target's own requests move with its entry (#272): fenced first, rewritten after both fences.
  const targetRebaseInput: RebaseMigratedChangeRequestsInput | null =
    targetPlacement && ownTargetBaseline
      ? {
          sourceMediaId: canonicalTarget.id,
          sourceBaseline: ownTargetBaseline,
          targetMediaId: canonicalTarget.id,
          targetBaseline: canonicalTarget.baseline!,
          placement: targetPlacement,
          actorUserId: input.actorUserId,
          now,
        }
      : null;
  const targetChecksHeldElsewhere = targetRebaseInput
    ? await fenceMigratedEvidenceChecksInTx(trx, targetRebaseInput)
    : new Set<string>();
  const rebaseInput: RebaseMigratedChangeRequestsInput = {
    sourceMediaId: source.id,
    sourceBaseline: source.baseline,
    targetMediaId: canonicalTarget.id,
    targetBaseline: canonicalTarget.baseline,
    placement,
    actorUserId: input.actorUserId,
    now,
  };
  const checksHeldElsewhere = await fenceMigratedEvidenceChecksInTx(trx, rebaseInput);
  if (targetRebaseInput && targetPlacement && adoptedSeasons) {
    // The target's own season 1 is the TMDB season its title names (「第七季」 → S7), in its own
    // baseline: its segments and requests move there before the source lands beside them.
    await placeCatalogEntrySegmentsInTx(trx, {
      mediaId: canonicalTarget.id,
      sourceBaseline: ownTargetBaseline!,
      targetBaseline: canonicalTarget.baseline!,
      placement: targetPlacement,
      targetSeasons: adoptedSeasons,
      now,
    });
    await rebaseMigratedChangeRequestsInTx(trx, targetRebaseInput, targetChecksHeldElsewhere);
  }

  // 1. Mark source redirected to canonicalTarget and flatten any chains pointing to source
  await trx
    .updateTable("media")
    .set({
      merged_into_media_id: canonicalTarget.id,
      updated_at: now,
    })
    .where("id", "=", source.id)
    .execute();

  await trx
    .updateTable("media")
    .set({
      merged_into_media_id: canonicalTarget.id,
      updated_at: now,
    })
    .where("merged_into_media_id", "=", source.id)
    .execute();

  // A film TMDB has no title for yet (「?」) goes by the merged entry's (#661): the target is what
  // clients find, and the source only redirects to it.
  if (
    source.type === "movie" &&
    isUsableTitle(source.title) &&
    !isUsableTitle(canonicalTarget.title) &&
    !isUsableTitle(seasonRows.find((row) => row.id === canonicalTarget.id)?.original_title)
  ) {
    await trx
      .updateTable("media")
      .set({
        title: source.title,
        original_title: source.original_title,
        year: sql`coalesce(year, ${source.year}::integer)`,
        updated_at: now,
      })
      .where("id", "=", canonicalTarget.id)
      .execute();
  }

  // 2. Migrate non-conflicting external_ids; conflicting ones remain on source as redirect keys
  const [sourceExternalIds, targetExternalIds] = await Promise.all([
    trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select(["id", "namespace", "native_id"])
      .where("media_id", "=", source.id)
      .$narrowType<{ namespace: ExternalIdNamespaceRow }>()
      .execute(),
    trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select(["id", "namespace", "native_id"])
      .where("media_id", "=", canonicalTarget.id)
      .$narrowType<{ namespace: ExternalIdNamespaceRow }>()
      .execute(),
  ]);

  const targetExtNamespaces = new Set(targetExternalIds.map((row) => row.namespace));
  let movedExternalIdCount = 0;

  for (const ext of sourceExternalIds) {
    if (!targetExtNamespaces.has(ext.namespace)) {
      await trx
        .updateTable("associations")
        .where("is_external_id", "=", true)
        .set({ media_id: canonicalTarget.id, updated_at: now })
        .where("id", "=", ext.id)
        .execute();
      targetExtNamespaces.add(ext.namespace);
      movedExternalIdCount += 1;
    }
  }

  await delistDisplacedSeedsInTx(trx, {
    rows: displacedSeeds,
    sourceMediaId: source.id,
    actorUserId: input.actorUserId,
    now,
  });

  const entrySeason = placement?.season ?? null;
  if (placement?.episodeOffset) {
    await boundTargetCatalogEntrySegmentsInTx(trx, {
      mediaId: canonicalTarget.id,
      baseline: canonicalTarget.baseline,
      placement,
      now,
    });
  }
  if (placement?.approved) {
    await placeApprovedEntrySegmentsInTx(trx, {
      mediaId: source.id,
      sourceBaseline: source.baseline!,
      targetBaseline: canonicalTarget.baseline!,
      placement,
      actorUserId: input.actorUserId,
      reason: reason ?? "media_merge",
      now,
    });
  } else if (placement !== null) {
    await placeCatalogEntrySegmentsInTx(trx, {
      mediaId: source.id,
      sourceBaseline: source.baseline!,
      targetBaseline: canonicalTarget.baseline!,
      placement,
      targetSeasons: adoptedSeasons ?? targetSide.seasons,
      now,
    });
  }
  if (adoptedSeasons) {
    // TMDB only adds seasons to the ones the target lists (#262), or the target's own entry has
    // already moved onto the TMDB season it is (#272), or TMDB's other seasons join the target's
    // own ones, which stay as they are (#291): no other segment of it moves. A target moved onto
    // its TMDB series whole (#543) takes its baseline too.
    await trx
      .updateTable("media")
      .set({
        seasons: JSON.stringify(adoptedSeasons),
        baseline: canonicalTarget.baseline,
        updated_at: now,
      })
      .where("id", "=", canonicalTarget.id)
      .execute();
  }

  // 3. Migrate variants and associations cleanly while preserving status precedence & defaults
  const [sourceVariants, targetVariants, sourceAssociations, targetAssociations] =
    await Promise.all([
      trx
        .selectFrom("variants")
        .select(["id", "platform", "description", "is_default"])
        .where("media_id", "=", source.id)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
      trx
        .selectFrom("variants")
        .select(["id", "platform", "description", "is_default"])
        .where("media_id", "=", canonicalTarget.id)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
      trx
        .selectFrom("associations")
        .where("is_external_id", "=", false)
        .select([
          "id",
          "namespace",
          "native_id",
          "variant_id",
          "status",
          "needs_review",
          "locked",
          "source",
        ])
        .where("media_id", "=", source.id)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
      trx
        .selectFrom("associations")
        .where("is_external_id", "=", false)
        .select([
          "id",
          "namespace",
          "native_id",
          "variant_id",
          "status",
          "needs_review",
          "locked",
          "source",
        ])
        .where("media_id", "=", canonicalTarget.id)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
    ]);

  const allAssocIds = [
    ...sourceAssociations.map((a) => a.id),
    ...targetAssociations.map((a) => a.id),
  ];
  const segmentsByAssoc = await loadSegmentsByAssociationIds(trx, allAssocIds);

  const targetAssocByKey = new Map(
    targetAssociations.map((a) => [`${a.namespace}:${a.native_id}`, a]),
  );
  const targetDefaultPlatforms = new Set<PlatformNamespace>(
    targetVariants.filter((v) => v.is_default).map((v) => v.platform),
  );
  const withSegments = (a: (typeof targetAssociations)[number]) => ({
    id: a.id,
    namespace: a.namespace,
    nativeId: a.native_id,
    variantId: a.variant_id,
    status: a.status,
    segments: segmentsByAssoc.get(a.id) ?? [],
  });
  // Shared collections holding the source's season beside the target's (#499), or its part of one
  // season beside the target's (#510), as the eligibility check found them: still ordered as the
  // collection lists them.
  const joinedKeys = new Set(
    (input.joinedSeasonCollections ?? []).map((c) => `${c.namespace}:${c.nativeId}`),
  );
  const collectionJoin =
    joinedKeys.size === 0
      ? null
      : collectionJoinOnHeldSeries(
          placement,
          {
            baseline: canonicalTarget.baseline,
            title: canonicalTarget.title,
            originalTitle:
              seasonRows.find((row) => row.id === canonicalTarget.id)?.original_title ?? null,
            ownSeasons: targetSeasons,
            seasons: adoptedSeasons ?? targetSeasons,
            entryPlacement: targetPlacement,
            externalIds: await trx
              .selectFrom("associations")
              .select(["namespace", "native_id as nativeId", "status"])
              .where("media_id", "=", canonicalTarget.id)
              .where("is_external_id", "=", true)
              .where("namespace", "=", "tmdb")
              .execute(),
          },
          input.targetTmdbSeasons,
        );
  for (const key of joinedKeys) {
    const incoming = sourceAssociations.find((a) => `${a.namespace}:${a.native_id}` === key);
    const existing = targetAssocByKey.get(key);
    if (
      !incoming ||
      !existing ||
      placement === null ||
      collectionJoin === null ||
      incoming.status !== "confirmed" ||
      existing.status !== "confirmed" ||
      incoming.needs_review ||
      existing.needs_review ||
      !joinsSeasonsOfOneCollection(
        segmentsByAssoc.get(incoming.id) ?? [],
        segmentsByAssoc.get(existing.id) ?? [],
        placement.season,
        canonicalTarget.baseline,
        adoptedSeasons ?? targetSeasons,
        collectionJoin,
      )
    )
      throw new MediaSyncError(
        "SEGMENT_OVERLAP",
        409,
        `Collection ${key} no longer holds season ${placement?.season ?? "?"} beside the target's own seasons`,
      );
  }
  const { groups: activeTargetSegmentsByVariant, conflict } = retainedTargetVariantSegments(
    sourceAssociations.map(withSegments),
    targetAssociations.map(withSegments),
    canonicalTarget.baseline,
    joinedKeys,
  );
  if (conflict) {
    throw new MediaSyncError(
      "SEGMENT_OVERLAP",
      409,
      `Variant ${conflict.variantId}: ${conflict.errors.join("; ")}`,
    );
  }

  const variantRemap = new Map<string, string>();
  const variantsToDelete: string[] = [];
  let movedVariantCount = 0;

  for (const sv of sourceVariants) {
    const matchingTarget = targetVariants.find(
      (tv) => tv.platform === sv.platform && tv.description === sv.description,
    );

    let coalesced = false;
    if (matchingTarget) {
      const incomingActiveAssocs = sourceAssociations.filter(
        (sa) =>
          sa.variant_id === sv.id &&
          sa.status !== "delisted" &&
          !targetAssocByKey.has(`${sa.namespace}:${sa.native_id}`),
      );
      const existingEntries = activeTargetSegmentsByVariant.get(matchingTarget.id) ?? [];
      const incomingEntries = incomingActiveAssocs.map((sa) => ({
        associationId: sa.id,
        segments: segmentsByAssoc.get(sa.id) ?? [],
      }));
      const combined = [...existingEntries, ...incomingEntries];
      const validation = validateVariantSegments(combined, {
        baseline: canonicalTarget.baseline,
      });

      if (validation.valid) {
        variantRemap.set(sv.id, matchingTarget.id);
        variantsToDelete.push(sv.id);
        activeTargetSegmentsByVariant.set(matchingTarget.id, combined);
        coalesced = true;
      }
    }

    if (!coalesced) {
      const keepDefault = Boolean(sv.is_default) && !targetDefaultPlatforms.has(sv.platform);
      await trx
        .updateTable("variants")
        .set({
          media_id: canonicalTarget.id,
          is_default: keepDefault,
          updated_at: now,
        })
        .where("id", "=", sv.id)
        .execute();

      if (keepDefault) {
        targetDefaultPlatforms.add(sv.platform);
      }
      variantRemap.set(sv.id, sv.id);
      movedVariantCount += 1;
    }
  }

  let movedAssociationCount = 0;
  for (const sa of sourceAssociations) {
    const key = `${sa.namespace}:${sa.native_id}`;
    const existingTarget = targetAssocByKey.get(key);
    const nextVariantId = sa.variant_id ? (variantRemap.get(sa.variant_id) ?? sa.variant_id) : null;

    if (!existingTarget) {
      await trx
        .updateTable("associations")
        .set({
          media_id: canonicalTarget.id,
          variant_id: nextVariantId,
          updated_at: now,
        })
        .where("id", "=", sa.id)
        .execute();

      if (sa.variant_id && nextVariantId && sa.variant_id !== nextVariantId) {
        await trx
          .updateTable("association_revisions")
          .set({ variant_id: nextVariantId })
          .where("association_id", "=", sa.id)
          .where("variant_id", "=", sa.variant_id)
          .execute();
      }
      if (sa.status !== "delisted") {
        movedAssociationCount += 1;
      }
    } else {
      const saSegs = segmentsByAssoc.get(sa.id) ?? [];
      const tgtSegs = segmentsByAssoc.get(existingTarget.id) ?? [];
      if (joinedKeys.has(key)) {
        // The source's season joins the target's in one collection (#499): both kept, in order.
        // Both confirmed and unflagged, as checked above.
        const joined = joinedCollectionSegments(tgtSegs, saSegs);
        const status = existingTarget.status;
        await trx
          .updateTable("associations")
          .set({
            variant_id: existingTarget.variant_id ?? nextVariantId,
            locked: Boolean(existingTarget.locked || sa.locked),
            source: existingTarget.source ?? sa.source,
            updated_at: now,
          })
          .where("id", "=", existingTarget.id)
          .execute();
        await trx.deleteFrom("segments").where("association_id", "=", existingTarget.id).execute();
        await trx
          .insertInto("segments")
          .values(
            joined.map((seg) => ({
              association_id: existingTarget.id,
              season: seg.season,
              episode_start: seg.episodeStart,
              episode_end: seg.episodeEnd,
              target_episode_start: seg.targetEpisodeStart,
              baseline: seg.baseline,
              non_linear: seg.nonLinear,
              needs_review: seg.needsReview,
            })),
          )
          .execute();
        const maxRevRow = await trx
          .selectFrom("association_revisions")
          .select(sql<number | null>`max(revision_number)`.as("max_rev"))
          .where("association_id", "=", existingTarget.id)
          .executeTakeFirst();
        const revRow = await trx
          .insertInto("association_revisions")
          .values({
            association_id: existingTarget.id,
            revision_number: (maxRevRow?.max_rev ?? 0) + 1,
            change_request_id: null,
            variant_id: existingTarget.variant_id ?? nextVariantId,
            status,
            segments: JSON.stringify(joined),
            actor_user_id: input.actorUserId,
            reason: `${reason ?? "media_merge"}; joined_season_collection: S${placement!.season}`,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await trx
          .updateTable("associations")
          .set({ current_revision_id: revRow.id, updated_at: now })
          .where("id", "=", existingTarget.id)
          .execute();
      } else if (preferSourceAssociation(sa.status, saSegs, existingTarget.status, tgtSegs)) {
        await trx
          .updateTable("associations")
          .set({
            status: sa.status,
            variant_id: existingTarget.variant_id ?? nextVariantId,
            needs_review: sa.needs_review || existingTarget.needs_review,
            locked: Boolean(existingTarget.locked || sa.locked),
            source: existingTarget.source ?? sa.source,
            updated_at: now,
          })
          .where("id", "=", existingTarget.id)
          .execute();

        await trx.deleteFrom("segments").where("association_id", "=", existingTarget.id).execute();
        if (saSegs.length > 0) {
          await trx
            .insertInto("segments")
            .values(
              saSegs.map((seg) => ({
                association_id: existingTarget.id,
                season: seg.season,
                episode_start: seg.episodeStart,
                episode_end: seg.episodeEnd,
                target_episode_start: seg.targetEpisodeStart,
                baseline: seg.baseline,
                non_linear: seg.nonLinear,
                needs_review: seg.needsReview,
              })),
            )
            .execute();
        }

        const maxRevRow = await trx
          .selectFrom("association_revisions")
          .select(sql<number | null>`max(revision_number)`.as("max_rev"))
          .where("association_id", "=", existingTarget.id)
          .executeTakeFirst();
        const revRow = await trx
          .insertInto("association_revisions")
          .values({
            association_id: existingTarget.id,
            revision_number: (maxRevRow?.max_rev ?? 0) + 1,
            change_request_id: null,
            variant_id: existingTarget.variant_id ?? nextVariantId,
            status: sa.status,
            segments: JSON.stringify(saSegs),
            actor_user_id: input.actorUserId,
            reason: reason ?? "media_merge_promoted_association",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await trx
          .updateTable("associations")
          .set({ current_revision_id: revRow.id, updated_at: now })
          .where("id", "=", existingTarget.id)
          .execute();
      }

      if (sa.status !== "delisted") {
        await trx
          .updateTable("associations")
          .set({
            status: "delisted",
            variant_id: nextVariantId,
            updated_at: now,
          })
          .where("id", "=", sa.id)
          .execute();
        await trx.deleteFrom("segments").where("association_id", "=", sa.id).execute();
      } else if (sa.variant_id !== nextVariantId) {
        await trx
          .updateTable("associations")
          .set({
            variant_id: nextVariantId,
            updated_at: now,
          })
          .where("id", "=", sa.id)
          .execute();
      }
    }
  }

  for (const [oldVariantId, newVariantId] of variantRemap.entries()) {
    if (oldVariantId !== newVariantId) {
      await trx
        .updateTable("change_requests")
        .set({ variant_id: newVariantId, updated_at: now })
        .where("variant_id", "=", oldVariantId)
        .execute();

      await trx
        .updateTable("association_revisions")
        .set({ variant_id: newVariantId })
        .where("variant_id", "=", oldVariantId)
        .execute();
    }
  }

  const migratedChangeRequestCount = await rebaseMigratedChangeRequestsInTx(
    trx,
    rebaseInput,
    checksHeldElsewhere,
  );

  await trx
    .updateTable("change_requests")
    .set({ media_id: canonicalTarget.id, updated_at: now })
    .where("media_id", "=", source.id)
    .execute();

  if (variantsToDelete.length > 0) {
    await trx.deleteFrom("variants").where("id", "in", variantsToDelete).execute();
  }

  // 4. Migrate review_corrections without violating (media_id, namespace, native_id) uniqueness
  const [sourceCorrections, targetCorrections] = await Promise.all([
    trx
      .selectFrom("review_corrections")
      .select(["change_request_id", "namespace", "native_id"])
      .where("media_id", "=", source.id)
      .execute(),
    trx
      .selectFrom("review_corrections")
      .select(["namespace", "native_id"])
      .where("media_id", "=", canonicalTarget.id)
      .execute(),
  ]);
  if (sourceCorrections.length > 0) {
    const targetCorrKeys = new Set(targetCorrections.map((c) => `${c.namespace}:${c.native_id}`));
    const conflictingCrIds = sourceCorrections
      .filter((c) => targetCorrKeys.has(`${c.namespace}:${c.native_id}`))
      .map((c) => c.change_request_id);
    if (conflictingCrIds.length > 0) {
      await trx
        .deleteFrom("review_corrections")
        .where("media_id", "=", source.id)
        .where("change_request_id", "in", conflictingCrIds)
        .execute();
    }
    await trx
      .updateTable("review_corrections")
      .set({ media_id: canonicalTarget.id })
      .where("media_id", "=", source.id)
      .execute();
  }

  // 5. Migrate non-conflicting platform_checks and purge stale checks for now-covered platforms
  const [sourceChecks, targetChecks, targetConfirmedPlatforms] = await Promise.all([
    trx
      .selectFrom("platform_checks")
      .select(["id", "platform"])
      .where("media_id", "=", source.id)
      .execute(),
    trx
      .selectFrom("platform_checks")
      .select(["platform"])
      .where("media_id", "=", canonicalTarget.id)
      .execute(),
    trx
      .selectFrom("associations")
      .where("is_external_id", "=", false)
      .select("namespace")
      .where("media_id", "=", canonicalTarget.id)
      .where("status", "=", "confirmed")
      .execute(),
  ]);

  const targetCheckedPlatforms = new Set(targetChecks.map((row) => row.platform));
  for (const check of sourceChecks) {
    if (!targetCheckedPlatforms.has(check.platform)) {
      await trx
        .updateTable("platform_checks")
        .set({ media_id: canonicalTarget.id, updated_at: now })
        .where("id", "=", check.id)
        .execute();
      targetCheckedPlatforms.add(check.platform);
    }
  }
  await trx.deleteFrom("platform_checks").where("media_id", "=", source.id).execute();

  const coveredPlatforms = targetConfirmedPlatforms
    .map((row) => row.namespace)
    .filter(isPlatformNamespace);
  if (coveredPlatforms.length > 0) {
    await trx
      .deleteFrom("platform_checks")
      .where("media_id", "=", canonicalTarget.id)
      .where("platform", "in", coveredPlatforms)
      .execute();
  }

  // 6. Coalesce demands from source into canonicalTarget and fulfill newly covered catalog demands
  await coalesceMediaDemandsInTx(trx, {
    sourceMediaId: source.id,
    targetMediaId: canonicalTarget.id,
    now,
  });

  // 7. Resolve open tmdb_missing_or_merged alerts & pairwise external-id conflict alerts; move the rest
  const resolvedMissingAlerts = await trx
    .updateTable("review_alerts")
    .set({
      status: "resolved",
      resolved_at: now,
      resolved_by_user_id: input.actorUserId,
    })
    .where("media_id", "=", source.id)
    .where("alert_type", "=", REVIEW_ALERT_TYPES.TMDB_MISSING_OR_MERGED)
    .where("status", "=", "open")
    .returning("id")
    .execute();

  const resolvedPairwiseConflictAlerts = await trx
    .updateTable("review_alerts")
    .set({
      status: "resolved",
      resolved_at: now,
      resolved_by_user_id: input.actorUserId,
    })
    .where("alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
    .where("status", "=", "open")
    .where((eb) =>
      eb.or([
        eb.and([
          eb("media_id", "=", source.id),
          eb.or([
            eb(eb.ref("details", "->>").key("otherMediaId"), "=", canonicalTarget.id),
            eb(eb.ref("details", "->>").key("conflictingMediaId"), "=", canonicalTarget.id),
          ]),
        ]),
        eb.and([
          eb("media_id", "=", canonicalTarget.id),
          eb.or([
            eb(eb.ref("details", "->>").key("otherMediaId"), "=", source.id),
            eb(eb.ref("details", "->>").key("conflictingMediaId"), "=", source.id),
          ]),
        ]),
      ]),
    )
    .returning("id")
    .execute();

  await trx
    .updateTable("review_alerts")
    .set({
      media_id: canonicalTarget.id,
      details: sql<JsonObject>`case when alert_type = ${REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT}
        then jsonb_build_object('claimantMediaId', media_id) || details else details end`,
    })
    .where("media_id", "=", source.id)
    .where("status", "=", "open")
    .execute();

  // 8. Mark any migrated/existing segments whose baseline mismatches target.baseline as needs_review
  const flaggedSegmentCount = await flagBaselineMismatchedSegments(
    trx,
    canonicalTarget.id,
    canonicalTarget.baseline,
    now,
  );

  if (flaggedSegmentCount > 0) {
    await recordOpenReviewAlert(trx, {
      alertType: REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW,
      mediaId: canonicalTarget.id,
      details: {
        reason: "media_merged_baseline_mismatch",
        sourceMediaId: source.id,
        sourceBaseline: source.baseline,
        targetBaseline: canonicalTarget.baseline,
        flaggedSegmentCount,
        actorUserId: input.actorUserId,
        mergeReason: reason,
        detectedAt: now.toISOString(),
      },
      dedupeByMediaAndType: true,
    });
  }

  await fulfillCoveredCatalogDemandsInTx(trx, {
    mediaId: canonicalTarget.id,
    now,
  });

  // The season this entry took may tell which season a neighbour with a wrong premiere is (#551):
  // 「第五季」 waits on 「第四季」 (`CatalogEntryPremiere.seasonHolder`).
  if (placement)
    await requeueBlockedOrphansInTx(trx, {
      mediaId: canonicalTarget.id,
      reasons: ["premiere_title_season_conflict"],
      now,
    });

  return {
    sourceMediaId: source.id,
    targetMediaId: canonicalTarget.id,
    movedExternalIdCount,
    movedVariantCount,
    movedAssociationCount,
    flaggedSegmentCount,
    resolvedAlertCount: resolvedMissingAlerts.length + resolvedPairwiseConflictAlerts.length,
    alreadyMerged: false,
    reassignedSeason: entrySeason,
    migratedChangeRequestCount,
  };
}

export async function mergeMedia(db: Db, input: MergeMediaInput): Promise<MergeMediaResult> {
  return db.transaction().execute((trx) => mergeMediaInTx(trx, input));
}

export async function switchMediaBaseline(
  db: Db,
  input: SwitchMediaBaselineInput,
): Promise<SwitchMediaBaselineResult> {
  if (!isUuid(input.mediaId)) {
    throw new MediaSyncError("INVALID_MEDIA_ID", 400, "mediaId must be a valid UUID");
  }

  if (input.newBaseline !== null && !isBaselineSource(input.newBaseline)) {
    throw new MediaSyncError(
      "INVALID_BASELINE",
      400,
      `Invalid baseline source: ${String(input.newBaseline)}`,
    );
  }

  const now = input.now ?? new Date();
  const reason = input.reason?.trim() || null;

  return db.transaction().execute(async (trx) => {
    const canonical = await resolveCanonicalMediaForUpdate(trx, input.mediaId);
    if (!canonical) {
      throw new MediaSyncError("MEDIA_NOT_FOUND", 404, `Media not found: ${input.mediaId}`);
    }

    const previousBaseline = canonical.baseline;
    await trx
      .updateTable("media")
      .set({
        baseline: input.newBaseline,
        updated_at: now,
      })
      .where("id", "=", canonical.id)
      .execute();

    const flaggedSegmentCount = await flagBaselineMismatchedSegments(
      trx,
      canonical.id,
      input.newBaseline,
      now,
    );

    if (flaggedSegmentCount > 0) {
      await recordOpenReviewAlert(trx, {
        alertType: REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW,
        mediaId: canonical.id,
        details: {
          reason: "baseline_switched",
          previousBaseline,
          newBaseline: input.newBaseline,
          flaggedSegmentCount,
          actorUserId: input.actorUserId ?? null,
          switchReason: reason,
          detectedAt: now.toISOString(),
        },
        dedupeByMediaAndType: true,
      });
    }

    return {
      mediaId: canonical.id,
      previousBaseline,
      baseline: input.newBaseline,
      flaggedSegmentCount,
    };
  });
}
