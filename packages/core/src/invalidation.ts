import {
  isPlatformNamespace,
  type CatalogNamespace,
  type Namespace,
  type NormalizedSegment,
  type SeasonSnapshot,
} from "@media-ref/client";
import type {
  Database,
  Db,
  ExternalIdNamespaceRow,
  JsonObject,
  SeasonSnapshotRow,
  StoredSegmentJson,
} from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import {
  createDefaultAdapterRegistry,
  isTier2Adapter,
  type AdapterRegistry,
  type CollectionEvidenceResult,
} from "./adapters/index.ts";
import {
  evaluateEvidenceGateStep1,
  evaluateEvidenceGateStep2,
  type CatalogEvidence,
} from "./evidence-gate.ts";
import { enqueueJob, type JobExecutionOutcome, type JobHandler } from "./jobs.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import { extractCollectionDisplay, isUuid, resolveCanonicalMediaById } from "./media-service.ts";
import type { MediaNumbering } from "./duplicate-merge-policy.ts";
import { createEpisodeEvidence, EpisodeFetchError } from "./episode-evidence.ts";
import { createTmdbGateway, type TmdbGateway, type TmdbGatewayConfig } from "./tmdb.ts";

export const INVALIDATION_RECHECK_JOB_TYPE = "invalidation_recheck";
export const DEFAULT_ANONYMOUS_INVALIDATION_THRESHOLD = 3;
export const MAX_INVALIDATION_REASON_LENGTH = 500;
const INVALIDATION_DAILY_LIMIT = 20;

export const LOCKED_ASSOCIATION_DELISTED_ALERT_TYPE = "locked_association_delisted";
export const ASSOCIATION_CONTENT_MISMATCH_ALERT_TYPE = "association_content_mismatch";
export const DELISTED_BY_RECHECK_REASON = "confirmed_delisted_by_recheck";

export type InvalidationErrorCode =
  | "INVALID_ASSOCIATION_ID"
  | "INVALID_REASON"
  | "INVALID_THRESHOLD"
  | "INVALIDATION_LIMIT_REACHED"
  | "ASSOCIATION_NOT_FOUND"
  | "ASSOCIATION_ALREADY_DELISTED"
  | "ASSOCIATION_NOT_CONFIRMED";

export class InvalidationError extends Error {
  readonly code: InvalidationErrorCode;
  readonly status: number;

  constructor(code: InvalidationErrorCode, status: number, message: string) {
    super(message);
    this.name = "InvalidationError";
    this.code = code;
    this.status = status;
  }
}

export type InvalidationReporterInput =
  | {
      reporterType: "user";
      reporterUserId: string;
    }
  | {
      reporterType: "api_key";
      reporterKeyId: string;
      reporterUserId?: string | null;
    };

export type ReportInvalidAssociationInput = InvalidationReporterInput & {
  associationId: string;
  reason?: string | null;
  anonymousInvalidationThreshold?: number;
  now?: Date;
};

export interface ReportInvalidAssociationResult {
  reportId: string;
  deduplicated: boolean;
  triggered: boolean;
  jobId: string | null;
  reportCount: number;
  threshold: number;
}

export function resolveAnonymousInvalidationThreshold(raw?: number): number {
  if (raw === undefined) {
    return DEFAULT_ANONYMOUS_INVALIDATION_THRESHOLD;
  }
  if (!Number.isInteger(raw) || raw < 1) {
    throw new InvalidationError(
      "INVALID_THRESHOLD",
      400,
      "anonymousInvalidationThreshold must be a positive integer",
    );
  }
  return raw;
}

function normalizeReason(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_INVALIDATION_REASON_LENGTH) {
    throw new InvalidationError(
      "INVALID_REASON",
      400,
      `reason must be at most ${MAX_INVALIDATION_REASON_LENGTH} characters`,
    );
  }
  return trimmed;
}

export async function reportInvalidAssociation(
  dbWrite: Db,
  input: ReportInvalidAssociationInput,
): Promise<ReportInvalidAssociationResult> {
  const associationId = input.associationId.trim().toLowerCase();
  if (!isUuid(associationId)) {
    throw new InvalidationError(
      "INVALID_ASSOCIATION_ID",
      400,
      "Association ID must be a valid UUID",
    );
  }

  const reason = normalizeReason(input.reason);
  const anonThreshold = resolveAnonymousInvalidationThreshold(input.anonymousInvalidationThreshold);
  const now = input.now ?? new Date();
  const dedupeKey = `${INVALIDATION_RECHECK_JOB_TYPE}:${associationId}`;

  return dbWrite.transaction().execute(async (trx) => {
    await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.INVALIDATION, associationId);

    const association = await trx
      .selectFrom("associations")
      .where("is_external_id", "=", false)
      .select(["id", "status"])
      .where("id", "=", associationId)
      .executeTakeFirst();

    if (!association) {
      throw new InvalidationError("ASSOCIATION_NOT_FOUND", 404, "Association not found");
    }

    if (association.status === "delisted") {
      throw new InvalidationError(
        "ASSOCIATION_ALREADY_DELISTED",
        409,
        "Association is already delisted",
      );
    }

    if (association.status !== "confirmed") {
      throw new InvalidationError(
        "ASSOCIATION_NOT_CONFIRMED",
        409,
        `Association in status "${association.status}" cannot be reported for invalidation`,
      );
    }

    const reporterUserId =
      input.reporterType === "user"
        ? input.reporterUserId
        : (input.reporterUserId ??
          (
            await trx
              .selectFrom("apikey")
              .select("referenceId")
              .where("id", "=", input.reporterKeyId)
              .executeTakeFirstOrThrow()
          ).referenceId);
    const existing =
      input.reporterType === "api_key"
        ? await trx
            .selectFrom("invalidation_reports")
            .select("id")
            .where("association_id", "=", associationId)
            .where("reporter_type", "=", "api_key")
            .where("reporter_key_id", "=", input.reporterKeyId)
            .where("recheck_job_id", "is", null)
            .executeTakeFirst()
        : undefined;

    if (!existing) {
      // Reports on different associations share the same account quota.
      await trx
        .selectFrom("user")
        .select("id")
        .where("id", "=", reporterUserId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const day = new Date(now);
      day.setUTCHours(0, 0, 0, 0);
      const today = await trx
        .selectFrom("invalidation_reports")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("reporter_user_id", "=", reporterUserId)
        .where("created_at", ">=", day)
        .where("created_at", "<", new Date(day.getTime() + 86_400_000))
        .executeTakeFirstOrThrow();
      if (Number(today.count) >= INVALIDATION_DAILY_LIMIT) {
        throw new InvalidationError(
          "INVALIDATION_LIMIT_REACHED",
          429,
          `At most ${INVALIDATION_DAILY_LIMIT} invalidation reports per day`,
        );
      }
    }

    if (input.reporterType === "user") {
      const enqueued = await enqueueJob(trx, {
        jobType: INVALIDATION_RECHECK_JOB_TYPE,
        payload: { associationId },
        dedupeKey,
        runAfter: now,
      });

      const inserted = await trx
        .insertInto("invalidation_reports")
        .values({
          association_id: associationId,
          reporter_type: "user",
          reporter_user_id: input.reporterUserId,
          reporter_key_id: null,
          reason,
          recheck_job_id: enqueued.job.id,
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      // Close any open anonymous reports in the current reporting cycle since a re-check is now queued.
      await trx
        .updateTable("invalidation_reports")
        .set({ recheck_job_id: enqueued.job.id })
        .where("association_id", "=", associationId)
        .where("recheck_job_id", "is", null)
        .execute();

      return {
        reportId: inserted.id,
        deduplicated: false,
        triggered: true,
        jobId: enqueued.job.id,
        reportCount: 1,
        threshold: 1,
      };
    }

    const { id: reportId } =
      existing ??
      (await trx
        .insertInto("invalidation_reports")
        .values({
          association_id: associationId,
          reporter_type: "api_key",
          reporter_user_id: reporterUserId,
          reporter_key_id: input.reporterKeyId,
          reason,
          recheck_job_id: null,
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow());
    const deduplicated = Boolean(existing);

    const countRow = await trx
      .selectFrom("invalidation_reports")
      .select((eb) => eb.fn.count("reporter_user_id").distinct().as("count"))
      .where("association_id", "=", associationId)
      .where("reporter_type", "=", "api_key")
      .where("recheck_job_id", "is", null)
      .executeTakeFirstOrThrow();

    const reportCount = Number(countRow.count);

    if (reportCount >= anonThreshold) {
      const enqueued = await enqueueJob(trx, {
        jobType: INVALIDATION_RECHECK_JOB_TYPE,
        payload: { associationId },
        dedupeKey,
        runAfter: now,
      });

      await trx
        .updateTable("invalidation_reports")
        .set({ recheck_job_id: enqueued.job.id })
        .where("association_id", "=", associationId)
        .where("reporter_type", "=", "api_key")
        .where("recheck_job_id", "is", null)
        .execute();

      return {
        reportId,
        deduplicated,
        triggered: true,
        jobId: enqueued.job.id,
        reportCount,
        threshold: anonThreshold,
      };
    }

    return {
      reportId,
      deduplicated,
      triggered: false,
      jobId: null,
      reportCount,
      threshold: anonThreshold,
    };
  });
}

export interface InvalidationRecheckJobOptions {
  adapterRegistry?: AdapterRegistry;
  /** Tells a season that has not premiered, so its empty collection is rechecked as approved. */
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
}

/**
 * Conflicts the review agent may approve over, by the collection fields each one is about.
 * Such a conflict, once approved, stays approved on a recheck while those fields read as they did
 * at review and the gate still reports the same code: the rerun gate re-derives an exception such
 * as media_type_single_episode from fresh data, so a changed collection loses it (#270). A count
 * conflict (one of the two versions of 《沙丘之子》 mapped, #575) also needs the segments to add up as
 * they did at review.
 */
const REVIEWED_CONFLICT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  title_mismatch: ["title", "originalTitle"],
  year_mismatch: ["year"],
  media_type_genre_channel: ["mediaType", "featureEpisodeCount"],
  media_type_single_episode: ["mediaType", "featureEpisodeCount"],
  media_type_platform_category: ["mediaType", "featureEpisodeCount"],
  segment_episode_count_mismatch: ["featureEpisodeCount"],
  // A film in parts (#289, #613): one work in the catalog, several entries on the page.
  episode_count_mismatch: ["featureEpisodeCount"],
};

/** Whether two segment totals a count conflict records, a number or an open end's range, are equal. */
function sameSegmentTotal(a: unknown, b: unknown): boolean {
  if (typeof a === "number" || typeof b === "number") return a === b;
  const [x, y] = [a, b] as Array<{ min?: unknown; max?: unknown } | null | undefined>;
  return typeof x?.min === "number" && x.min === y?.min && x.max === y?.max;
}

/**
 * The movie catalog with the film's runtime, which the media snapshot does not keep: the gate reads
 * a tv collection against it as the film in a genre or series channel (#289, #304). A TMDB catalog
 * fetches it; another takes the runtime the approving evidence recorded from the media's 豆瓣 or
 * Bangumi entry (#328), even when the media's baseline is another catalog (豆瓣 listing an IMDb ID
 * makes IMDb the baseline). A failed fetch or no record adds nothing, and the gate keeps the plain
 * media_type_mismatch where it needs the runtime.
 */
async function withMovieRuntime(
  db: Db,
  gateway: TmdbGateway,
  catalog: CatalogEvidence,
  association: { media_id: string; current_revision_id: string | null },
): Promise<CatalogEvidence> {
  if (typeof catalog.runtimeMinutes === "number") return catalog;
  const tmdbId = catalog.namespace === "tmdb" && catalog.canonicalId.match(/^movie:(\d+)$/)?.[1];
  const recorded = await recordedCatalogEntry(db, catalog, association);
  if (!tmdbId) return { ...catalog, ...recorded };
  // A media approved through its 豆瓣 entry may have gained the TMDB ID since: that entry's aliases
  // still name the film (#574).
  const film = recorded?.aliases ? { ...catalog, aliases: recorded.aliases } : catalog;
  try {
    const runtimeMinutes = (await gateway.fetchMediaSnapshotAndExternalIds("movie", tmdbId))
      ?.runtimeMinutes;
    return typeof runtimeMinutes === "number" && runtimeMinutes > 0
      ? { ...film, runtimeMinutes }
      : film;
  } catch {
    return film;
  }
}

/**
 * The film runtime and the aliases (a 特别篇 the film is only known by as an alias, #574; the alias
 * a page of labelled episodes is titled with, #612) that the association's current revision recorded from its catalog, when that catalog
 * entry is this media's: the catalog the media is checked against, or one of its confirmed 豆瓣 or
 * Bangumi entries. The baseline is chosen apart from the catalog the evidence came from.
 */
async function recordedCatalogEntry(
  db: Db,
  catalog: CatalogEvidence,
  association: { media_id: string; current_revision_id: string | null },
): Promise<Pick<CatalogEvidence, "runtimeMinutes" | "aliases"> | null> {
  if (!association.current_revision_id) return null;
  const row = await db
    .selectFrom("association_revisions")
    .innerJoin("change_requests", "change_requests.id", "association_revisions.change_request_id")
    .select("change_requests.evidence")
    .where("association_revisions.id", "=", association.current_revision_id)
    .executeTakeFirst();
  if (!row) return null;
  const recorded = parseJsonObject(row.evidence).catalog as
    | { namespace?: unknown; canonicalId?: unknown; runtimeMinutes?: unknown; aliases?: unknown }
    | undefined;
  const minutes = recorded?.runtimeMinutes;
  const aliases = Array.isArray(recorded?.aliases)
    ? recorded.aliases.filter((alias): alias is string => typeof alias === "string")
    : [];
  const entry = {
    ...(typeof minutes === "number" && minutes > 0 ? { runtimeMinutes: minutes } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
  };
  const { namespace, canonicalId } = recorded ?? {};
  if (typeof namespace !== "string" || typeof canonicalId !== "string") return null;
  if (namespace === catalog.namespace && canonicalId === catalog.canonicalId) return entry;
  if (namespace !== "douban" && namespace !== "bangumi") return null;
  const confirmed = await db
    .selectFrom("associations")
    .select("id")
    .where("media_id", "=", association.media_id)
    .where("namespace", "=", namespace)
    .where("native_id", "=", canonicalId)
    .where("status", "=", "confirmed")
    .executeTakeFirst();
  return confirmed ? entry : null;
}

/** Each conflict the current revision was approved over that still stands, by the catalog value it had. */
async function reviewedConflictCodes(
  db: Db,
  revisionId: string | null,
  collection: Record<string, unknown>,
): Promise<Map<string, unknown>> {
  const codes = new Map<string, unknown>();
  if (!revisionId) return codes;
  const row = await db
    .selectFrom("association_revisions")
    .innerJoin("change_requests", "change_requests.id", "association_revisions.change_request_id")
    .select(["change_requests.evidence", "change_requests.status"])
    .where("association_revisions.id", "=", revisionId)
    .executeTakeFirst();
  if (!row || row.status !== "approved") return codes;
  const evidence = parseJsonObject(row.evidence);
  type Review = { verdict?: unknown; reasons?: Array<{ code?: unknown }> } | undefined;
  // A later keep verdict replaces reviewAgent and leaves the approval it kept as approvedReview.
  const latest = evidence.reviewAgent as Review;
  const review = latest?.verdict === "approve" ? latest : (evidence.approvedReview as Review);
  if (review?.verdict !== "approve") return codes;
  const explained = new Set((review.reasons ?? []).map((r) => r.code));
  const gate = evidence.gate as
    | { conflicts?: Array<{ code?: unknown; catalogValue?: unknown }> }
    | undefined;
  const recorded = (evidence.collection ?? {}) as Record<string, unknown>;
  for (const conflict of gate?.conflicts ?? []) {
    const code = conflict.code;
    if (typeof code !== "string" || !explained.has(code)) continue;
    const fields = REVIEWED_CONFLICT_FIELDS[code];
    if (fields?.every((field) => (recorded[field] ?? null) === (collection[field] ?? null))) {
      codes.set(code, conflict.catalogValue);
    }
  }
  return codes;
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
  let entries: SeasonSnapshotRow[] = [];
  if (Array.isArray(raw)) {
    entries = raw as SeasonSnapshotRow[];
  } else if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        entries = parsed as SeasonSnapshotRow[];
      }
    } catch {
      entries = [];
    }
  }
  return entries.map((entry) => ({
    season: entry.season,
    episodeCount: entry.episodeCount,
    airYear: entry.airYear ?? null,
  }));
}

async function recordOpenAssociationReviewAlert(
  trx: Transaction<Database>,
  input: {
    alertType: string;
    mediaId: string;
    associationId: string;
    details: JsonObject;
  },
): Promise<{ id: string; created: boolean }> {
  const existing = await trx
    .selectFrom("review_alerts")
    .select(["id", "details"])
    .where("association_id", "=", input.associationId)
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
        prevDetails.firstDetectedAt ?? prevDetails.checkedAt ?? input.details.checkedAt,
    };
    await trx
      .updateTable("review_alerts")
      .set({ details: JSON.stringify(mergedDetails) })
      .where("id", "=", existing.id)
      .execute();
    return { id: existing.id, created: false };
  }

  const inserted = await trx
    .insertInto("review_alerts")
    .values({
      alert_type: input.alertType,
      media_id: input.mediaId,
      association_id: input.associationId,
      status: "open",
      details: JSON.stringify(input.details),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  return { id: inserted.id, created: true };
}

export async function loadCatalogEvidenceForMedia(
  db: Db,
  initialMediaId: string,
): Promise<CatalogEvidence | null> {
  const mediaRow = await resolveCanonicalMediaById(db, initialMediaId);
  if (!mediaRow) {
    return null;
  }

  const externalIdRows = await db
    .selectFrom("associations")
    .where("is_external_id", "=", true)
    .select(["namespace", "native_id"])
    .where("media_id", "=", mediaRow.id)
    .$narrowType<{ namespace: ExternalIdNamespaceRow }>()
    .execute();

  const externalIds: Partial<Record<Namespace, string>> = {};
  for (const row of externalIdRows) {
    externalIds[row.namespace] = row.native_id;
  }

  let catalogNamespace: CatalogNamespace = "tmdb";
  let canonicalId = mediaRow.id;
  if (externalIds.tmdb) {
    catalogNamespace = "tmdb";
    canonicalId = externalIds.tmdb;
  } else if (mediaRow.baseline && externalIds[mediaRow.baseline]) {
    catalogNamespace = mediaRow.baseline;
    canonicalId = externalIds[mediaRow.baseline]!;
  } else if (mediaRow.baseline) {
    catalogNamespace = mediaRow.baseline;
    canonicalId = mediaRow.id;
  }

  return {
    namespace: catalogNamespace,
    canonicalId,
    mediaType: mediaRow.type,
    title: mediaRow.title,
    originalTitle: mediaRow.original_title,
    year: mediaRow.year,
    seasons: parseSeasonsSnapshot(mediaRow.seasons),
    externalIds,
  };
}

/** How the media numbers its seasons, for `alignedCatalogSeasons`; null without the media. */
export async function loadMediaNumbering(db: Db, mediaId: string): Promise<MediaNumbering | null> {
  const media = await resolveCanonicalMediaById(db, mediaId);
  if (!media) return null;
  const externalIds = await db
    .selectFrom("associations")
    .select(["namespace", "native_id", "status"])
    .where("media_id", "=", media.id)
    .where("is_external_id", "=", true)
    .execute();
  return {
    baseline: media.baseline,
    title: media.title,
    originalTitle: media.original_title,
    seasons: parseSeasonsSnapshot(media.seasons),
    externalIds: externalIds.map(({ namespace, native_id, status }) => ({
      namespace,
      nativeId: native_id,
      status,
    })),
  };
}

/**
 * Takes a confirmed association down: a `delisted` revision carrying its current segments and
 * `reason`, then the association itself. The caller holds the media-namespace lock and the row.
 */
export async function writeDelistedRevisionInTx(
  trx: Transaction<Database>,
  input: {
    association: { id: string; variant_id: string | null };
    reason: string;
    now: Date;
  },
): Promise<string> {
  const { association } = input;
  const segmentRows = await trx
    .selectFrom("segments")
    .select([
      "season",
      "episode_start",
      "episode_end",
      "target_episode_start",
      "baseline",
      "non_linear",
      "needs_review",
    ])
    .where("association_id", "=", association.id)
    .orderBy("season", "asc")
    .orderBy("episode_start", "asc")
    .orderBy("id", "asc")
    .execute();

  const snapshotSegments: StoredSegmentJson[] = segmentRows.map((seg) => ({
    season: seg.season,
    episodeStart: seg.episode_start,
    episodeEnd: seg.episode_end,
    targetEpisodeStart: seg.target_episode_start,
    baseline: seg.baseline,
    nonLinear: Boolean(seg.non_linear),
    needsReview: Boolean(seg.needs_review),
  }));

  const maxRevRow = await trx
    .selectFrom("association_revisions")
    .select(sql<number | null>`max(revision_number)`.as("max_rev"))
    .where("association_id", "=", association.id)
    .executeTakeFirst();

  const nextRevisionNumber = (maxRevRow?.max_rev ?? 0) + 1;

  const newRevision = await trx
    .insertInto("association_revisions")
    .values({
      association_id: association.id,
      revision_number: nextRevisionNumber,
      change_request_id: null,
      variant_id: association.variant_id,
      status: "delisted",
      segments: JSON.stringify(snapshotSegments),
      actor_user_id: null,
      reason: input.reason,
      created_at: input.now,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  await trx
    .updateTable("associations")
    .set({
      status: "delisted",
      needs_review: false,
      current_revision_id: newRevision.id,
      updated_at: input.now,
    })
    .where("id", "=", association.id)
    .execute();

  return newRevision.id;
}

async function handleConfirmedNotFoundInTx(
  trx: Transaction<Database>,
  input: {
    associationId: string;
    mediaId: string;
    namespace: Database["associations"]["namespace"];
    nativeId: string;
    platformReason: string | null;
    jobId: string;
    now: Date;
  },
): Promise<{
  outcome: "skipped" | "locked_alert" | "delisted";
  platformMarkedNotFound: boolean;
}> {
  await acquireAdvisoryLock(
    trx,
    ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE,
    `${input.mediaId}:${input.namespace}`,
  );

  const currentAssoc = await trx
    .selectFrom("associations")
    .where("is_external_id", "=", false)
    .select(["id", "media_id", "namespace", "native_id", "variant_id", "status", "locked"])
    .where("id", "=", input.associationId)
    .forUpdate()
    .executeTakeFirst();

  if (!currentAssoc || currentAssoc.status !== "confirmed") {
    return { outcome: "skipped", platformMarkedNotFound: false };
  }

  if (currentAssoc.locked) {
    await recordOpenAssociationReviewAlert(trx, {
      alertType: LOCKED_ASSOCIATION_DELISTED_ALERT_TYPE,
      mediaId: currentAssoc.media_id,
      associationId: currentAssoc.id,
      details: {
        reason: "platform_returned_not_found",
        namespace: currentAssoc.namespace,
        nativeId: currentAssoc.native_id,
        platformReason: input.platformReason,
        checkedAt: input.now.toISOString(),
        jobId: input.jobId,
      },
    });
    return { outcome: "locked_alert", platformMarkedNotFound: false };
  }

  await writeDelistedRevisionInTx(trx, {
    association: currentAssoc,
    reason: DELISTED_BY_RECHECK_REASON,
    now: input.now,
  });

  let platformMarkedNotFound = false;
  if (isPlatformNamespace(currentAssoc.namespace)) {
    const remainingRow = await trx
      .selectFrom("associations")
      .where("is_external_id", "=", false)
      .select(sql<string>`count(*)`.as("count"))
      .where("media_id", "=", currentAssoc.media_id)
      .where("namespace", "=", currentAssoc.namespace)
      .where("status", "=", "confirmed")
      .executeTakeFirstOrThrow();

    if (Number(remainingRow.count) === 0) {
      await trx
        .insertInto("platform_checks")
        .values({
          media_id: currentAssoc.media_id,
          platform: currentAssoc.namespace,
          status: "not_found",
          checked_at: input.now,
          attempt_count: 1,
          next_retry_at: null,
          updated_at: input.now,
        })
        .onConflict((oc) =>
          oc.columns(["media_id", "platform"]).doUpdateSet({
            status: "not_found",
            checked_at: input.now,
            attempt_count: sql<number>`platform_checks.attempt_count + 1`,
            updated_at: input.now,
          }),
        )
        .execute();
      platformMarkedNotFound = true;
    }
  }

  return { outcome: "delisted", platformMarkedNotFound };
}

type CheckedAssociation = {
  id: string;
  media_id: string;
  namespace: Namespace;
  native_id: string;
  current_revision_id: string | null;
};

function lockCheckedAssociation(trx: Transaction<Database>, association: CheckedAssociation) {
  return trx
    .selectFrom("associations")
    .select(["id", "media_id", "needs_review", "locked"])
    .where("id", "=", association.id)
    .where("media_id", "=", association.media_id)
    .where("namespace", "=", association.namespace)
    .where("native_id", "=", association.native_id)
    .where("current_revision_id", "is not distinct from", association.current_revision_id)
    .where("is_external_id", "=", false)
    .where("status", "=", "confirmed")
    .forUpdate()
    .executeTakeFirst();
}

const STEP1_MISMATCH = "evidence_gate_step1_mismatch";

function mismatchAlerts(trx: Transaction<Database>, association: CheckedAssociation) {
  return trx
    .selectFrom("review_alerts")
    .where("association_id", "=", association.id)
    .where("media_id", "=", association.media_id)
    .where("alert_type", "=", ASSOCIATION_CONTENT_MISMATCH_ALERT_TYPE);
}

async function canAttributeRepeatMismatch(
  trx: Transaction<Database>,
  association: CheckedAssociation,
) {
  if (!association.current_revision_id) return false;
  const query = mismatchAlerts(trx, association)
    .select(["details", "status", "resolved_by_user_id"])
    .limit(2)
    .forUpdate();
  let alerts = await query.where("status", "=", "open").execute();
  // A closed, unversioned alert could never have authorized recovery. Use it to explain a new
  // mismatch only if it is the association's sole alert of this type, never an old cycle.
  if (!alerts.length) alerts = await query.execute();
  const [alert] = alerts;
  if (!alert || alerts.length !== 1) return false;
  const evidence = parseJsonObject(alert.details);
  if (
    alert.status === "resolved" &&
    (alert.resolved_by_user_id === null || "revisionId" in evidence)
  )
    return false;
  if (
    evidence.reason === STEP1_MISMATCH &&
    evidence.revisionId === association.current_revision_id
  ) {
    return evidence.pendingRecovery !== false;
  }
  if (
    "revisionId" in evidence ||
    "checkedRevisionId" in evidence ||
    "pendingRecovery" in evidence ||
    evidence.reason !== STEP1_MISMATCH ||
    evidence.namespace !== association.namespace ||
    evidence.nativeId !== association.native_id ||
    typeof evidence.jobId !== "string" ||
    !isUuid(evidence.jobId)
  )
    return false;

  // Approval creates a clean association. With this as its only revision, a genuine earlier
  // confirmed-content mismatch cannot belong to an older revision or to a failed seed check.
  const revisions = await trx
    .selectFrom("association_revisions as r")
    .leftJoin("change_requests as cr", "cr.id", "r.change_request_id")
    .select([
      "r.id",
      "r.status",
      "r.revision_number",
      "cr.applied_association_id",
      "cr.applied_revision_id",
    ])
    .where("r.association_id", "=", association.id)
    .limit(2)
    .execute();
  const [initial] = revisions;
  if (
    revisions.length !== 1 ||
    !initial ||
    initial.id !== association.current_revision_id ||
    initial.revision_number !== 1 ||
    initial.status !== "confirmed" ||
    initial.applied_association_id !== association.id ||
    initial.applied_revision_id !== initial.id
  )
    return false;
  const job = await trx
    .selectFrom("background_jobs")
    .select("id")
    .where("id", "=", evidence.jobId)
    .where("job_type", "=", INVALIDATION_RECHECK_JOB_TYPE)
    .where("status", "=", "completed")
    .where(sql<string>`payload->>'associationId'`, "=", association.id)
    .where(sql<string>`result->>'associationId'`, "=", association.id)
    .where(sql<string>`result->>'outcome'`, "=", "content_mismatch")
    .executeTakeFirst();
  return Boolean(job);
}

async function recoverMismatchInTx(
  trx: Transaction<Database>,
  association: CheckedAssociation,
  jobId: string,
  now: Date,
) {
  const revision = association.current_revision_id;
  if (!revision) return false;
  const rows = await mismatchAlerts(trx, association)
    .select(["id", "status", "details", "resolved_by_user_id"])
    .where((eb) =>
      eb.or([eb("status", "=", "open"), eb(sql<string>`details->>'revisionId'`, "=", revision)]),
    )
    .where(sql<boolean>`not (details @> '{"pendingRecovery":false}'::jsonb)`)
    .forUpdate()
    .execute();
  const candidates = rows.map((row) => ({ ...row, details: parseJsonObject(row.details) }));
  const attributed = candidates.filter(
    ({ details }) => details.reason === STEP1_MISMATCH && details.revisionId === revision,
  );
  const open = candidates.filter((row) => row.status === "open");
  if (
    !attributed.length ||
    open.some(
      (row) =>
        !attributed.includes(row) &&
        (row.details.checkedRevisionId !== revision || "revisionId" in row.details),
    )
  )
    return false;

  let owners = attributed.filter(
    (row) => row.status === "open" || row.details.pendingRecovery === true,
  );
  if (!owners.length) {
    // The old RPC could re-close an already recovered alert. Without a receipt accept only one
    // manual closure, and only when no earlier pass could have spent its proof.
    if (attributed.length !== 1 || attributed[0]!.resolved_by_user_id === null) return false;
    const priorPass = await trx
      .selectFrom("background_jobs")
      .select("id")
      .where("job_type", "=", INVALIDATION_RECHECK_JOB_TYPE)
      .where("status", "=", "completed")
      .where("id", "!=", jobId)
      .where(sql<string>`payload->>'associationId'`, "=", association.id)
      .where(sql<string>`result->>'outcome'`, "=", "still_valid")
      .where(sql<boolean>`result ? 'matchedBy' and not (result ? 'checkedRevisionId')`)
      .executeTakeFirst();
    if (priorPass) return false;
    owners = attributed;
  }
  await trx
    .updateTable("review_alerts")
    .set({
      status: "resolved",
      resolved_at: sql`case when status = 'open' then ${now}::timestamptz else resolved_at end`,
      details: sql`details || '{"pendingRecovery":false}'::jsonb`,
    })
    .where("id", "in", [...new Set([...owners, ...open].map((r) => r.id))])
    .execute();
  return true;
}

async function flagAssociationContentMismatchInTx(
  trx: Transaction<Database>,
  input: {
    association: CheckedAssociation;
    details: JsonObject;
    now: Date;
  },
): Promise<boolean> {
  const currentAssoc = await lockCheckedAssociation(trx, input.association);
  if (!currentAssoc) {
    return false;
  }

  await trx
    .updateTable("associations")
    .set({
      needs_review: true,
      updated_at: input.now,
    })
    .where("id", "=", currentAssoc.id)
    .execute();

  const ownsFlag =
    !currentAssoc.needs_review || (await canAttributeRepeatMismatch(trx, input.association));
  await recordOpenAssociationReviewAlert(trx, {
    alertType: ASSOCIATION_CONTENT_MISMATCH_ALERT_TYPE,
    mediaId: currentAssoc.media_id,
    associationId: currentAssoc.id,
    details: {
      ...input.details,
      checkedRevisionId: input.association.current_revision_id,
      ...(ownsFlag
        ? {
            reason: STEP1_MISMATCH,
            pendingRecovery: true,
            revisionId: input.association.current_revision_id,
          }
        : {}),
    },
  });

  return true;
}

export function createInvalidationRecheckJobHandler(
  options: InvalidationRecheckJobOptions = {},
): JobHandler {
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();

  return async (ctx): Promise<JobExecutionOutcome> => {
    const rawAssociationId = ctx.job.payload.associationId;
    if (typeof rawAssociationId !== "string" || !isUuid(rawAssociationId)) {
      return {
        status: "failed",
        errorMessage: "invalidation_recheck job payload requires a valid associationId UUID",
      };
    }

    const association = await ctx.db
      .selectFrom("associations")
      .where("is_external_id", "=", false)
      .select([
        "id",
        "media_id",
        "namespace",
        "native_id",
        "status",
        "locked",
        "current_revision_id",
      ])
      .where("id", "=", rawAssociationId)
      .executeTakeFirst();

    if (!association) {
      return {
        status: "completed",
        result: {
          associationId: rawAssociationId,
          skipped: true,
          reason: "association_not_found",
        },
      };
    }

    if (association.status !== "confirmed") {
      return {
        status: "completed",
        result: {
          associationId: association.id,
          skipped: true,
          reason: `association_status_${association.status}`,
        },
      };
    }

    const adapter = adapterRegistry.get(association.namespace);
    if (!adapter || !isTier2Adapter(adapter)) {
      return {
        status: "completed",
        result: {
          associationId: association.id,
          skipped: true,
          reason: "adapter_tier_1_manual_review",
        },
      };
    }

    let collectionResult: CollectionEvidenceResult;
    try {
      collectionResult = await adapter.fetchCollection(association.native_id, ctx.outbound);
    } catch (error) {
      return {
        status: "retry",
        errorMessage:
          error instanceof Error ? error.message : "Failed to re-check platform collection",
      };
    }

    // Case A: transient_error (timeout / 5xx) -> retry with backoff, NEVER delist
    if (collectionResult.status === "transient_error") {
      return {
        status: "retry",
        ...(collectionResult.retryAfterMs !== undefined
          ? { delayMs: collectionResult.retryAfterMs }
          : {}),
        errorMessage: collectionResult.reason,
      };
    }

    // Case B: platform explicitly confirms collection does not exist
    if (collectionResult.status === "not_found") {
      return {
        status: "completed",
        result: {
          associationId: association.id,
          outcome: association.locked ? "locked_alert_created" : "delisted",
          reason: collectionResult.reason ?? "not_found",
        },
        async onCommit(trx) {
          await handleConfirmedNotFoundInTx(trx, {
            associationId: association.id,
            mediaId: association.media_id,
            namespace: association.namespace,
            nativeId: association.native_id,
            platformReason: collectionResult.reason ?? null,
            jobId: ctx.job.id,
            now: ctx.now,
          });
        },
      };
    }

    // Case C: page still exists -> re-run Evidence Gate Step 1 against current catalog snapshot
    const [catalogEvidence, segmentRows] = await Promise.all([
      loadCatalogEvidenceForMedia(ctx.db, association.media_id),
      ctx.db
        .selectFrom("segments")
        .select([
          "season",
          "episode_start",
          "episode_end",
          "target_episode_start",
          "baseline",
          "non_linear",
          "needs_review",
        ])
        .where("association_id", "=", association.id)
        .orderBy("season", "asc")
        .orderBy("episode_start", "asc")
        .orderBy("id", "asc")
        .execute(),
    ]);
    if (!catalogEvidence) {
      return {
        status: "completed",
        result: {
          associationId: association.id,
          outcome: "still_valid",
          reason: "media_snapshot_unavailable",
        },
      };
    }

    const segments: NormalizedSegment[] = segmentRows.map((seg) => ({
      season: seg.season,
      episodeStart: seg.episode_start,
      episodeEnd: seg.episode_end,
      targetEpisodeStart: seg.target_episode_start,
      baseline: seg.baseline,
      nonLinear: Boolean(seg.non_linear),
      needsReview: Boolean(seg.needs_review),
    }));

    // A movie mapped into a tv catalog may be episodes filed as films: fetch the mapped seasons'
    // runtimes, as the evidence job did, so the gate can re-derive that exception (#270, #304). A tv
    // collection of a movie catalog may be the film in a channel: fetch the film's runtime (#304).
    const gateway = options.tmdbGateway ?? createTmdbGateway(ctx.outbound, options.tmdbConfig);
    // The media snapshot keeps no aliases, which may name such a movie page (#612).
    const tvCatalog =
      collectionResult.info.mediaType === "movie" && catalogEvidence.mediaType === "tv"
        ? {
            ...catalogEvidence,
            aliases: (await recordedCatalogEntry(ctx.db, catalogEvidence, association))?.aliases,
          }
        : catalogEvidence;
    let gateCatalog;
    try {
      gateCatalog =
        collectionResult.info.mediaType === "tv" && catalogEvidence.mediaType === "movie"
          ? await withMovieRuntime(ctx.db, gateway, catalogEvidence, association)
          : await createEpisodeEvidence(gateway, tvCatalog, ctx.now).forCollection(
              collectionResult.info,
              segments,
              "invalidation",
            );
    } catch (error) {
      if (error instanceof EpisodeFetchError)
        return { status: "retry", errorMessage: error.message };
      throw error;
    }
    const rerun = evaluateEvidenceGateStep1(gateCatalog, collectionResult.info, { segments });
    // Conflicts the review agent approved this revision over stay approved while their evidence holds.
    const reviewed =
      rerun.decision === "pass"
        ? new Map<string, unknown>()
        : await reviewedConflictCodes(
            ctx.db,
            association.current_revision_id,
            collectionResult.info as unknown as Record<string, unknown>,
          );
    const unreviewed = rerun.conflicts.filter((c) => !reviewed.has(c.code));
    const step1: typeof rerun =
      rerun.decision !== "pass" && unreviewed.length === 0
        ? { ...rerun, decision: "pass", conflicts: [], reasons: [] }
        : { ...rerun, conflicts: unreviewed, reasons: unreviewed.map((c) => c.message) };
    // With segments the episode count is checked against them in Step 2; only that part reruns here,
    // so a collection that lost the positions its segments claim is still caught. An empty one of a
    // season not yet premiered stays approved, as the evidence job approved it, and so does a
    // miniseries whose other language versions the approval left unmapped (#575).
    const countConflicts =
      step1.decision === "pass"
        ? evaluateEvidenceGateStep2({
            catalog: gateCatalog,
            collection: collectionResult.info,
            segments,
            setDefaultVariant: false,
            variantDescription: null,
            step1,
          }).conflicts.filter(
            (c) =>
              c.field === "featureEpisodeCount" &&
              !(
                reviewed.has("media_type_platform_category") &&
                reviewed.has(c.code) &&
                sameSegmentTotal(reviewed.get(c.code), c.catalogValue)
              ),
          )
        : [];
    const conflicts = [...step1.conflicts, ...countConflicts];
    if (conflicts.length === 0) {
      const display = extractCollectionDisplay({
        checkedAt: ctx.now.toISOString(),
        catalog: { mediaType: catalogEvidence.mediaType },
        collection: collectionResult.info,
      });
      return {
        status: "completed",
        result: {
          associationId: association.id,
          outcome: "still_valid",
          matchedBy: step1.matchedBy,
          checkedRevisionId: association.current_revision_id,
        },
        async onCommit(trx) {
          const current = await lockCheckedAssociation(trx, association);
          if (!current) return;
          const resolved =
            current.needs_review &&
            !current.locked &&
            (await recoverMismatchInTx(trx, association, ctx.job.id, ctx.now));
          if (resolved || Object.keys(display).length > 0) {
            await trx
              .updateTable("associations")
              .set({
                ...display,
                ...(resolved ? { needs_review: false, updated_at: ctx.now } : {}),
              })
              .where("id", "=", association.id)
              .execute();
          }
        },
      };
    }

    const mismatchDetails: JsonObject = {
      namespace: association.namespace,
      nativeId: association.native_id,
      conflicts,
      reasons: conflicts.map((c) => c.message),
      collection: {
        namespace: collectionResult.info.namespace,
        canonicalId: collectionResult.info.canonicalId,
        title: collectionResult.info.title,
        originalTitle: collectionResult.info.originalTitle ?? null,
        year: collectionResult.info.year,
        mediaType: collectionResult.info.mediaType,
        featureEpisodeCount: collectionResult.info.featureEpisodeCount,
      },
      checkedAt: ctx.now.toISOString(),
      jobId: ctx.job.id,
    };

    return {
      status: "completed",
      result: {
        associationId: association.id,
        outcome: "content_mismatch",
        conflicts: conflicts.map((conflict) => conflict.code),
      },
      async onCommit(trx) {
        await flagAssociationContentMismatchInTx(trx, {
          association,
          details: mismatchDetails,
          now: ctx.now,
        });
      },
    };
  };
}
