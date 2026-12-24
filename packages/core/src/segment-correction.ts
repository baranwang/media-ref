import {
  getNamespaceCapabilities,
  getNamespaceGroup,
  validateSharedCollectionSegments,
  type BaselineSource,
  type NormalizedSegment,
  type SegmentValidationError,
} from "@media-ref/client";
import type { Database, Db } from "@media-ref/db";
import type { Transaction } from "kysely";
import {
  fulfillCoveredCatalogDemandsInTx,
  fulfillCoveredDemandsForAssociationInTx,
  fulfillCoveredGroupDemandsInTx,
  reopenDemandsAfterSegmentMoveInTx,
} from "./demands.ts";
import { parseMediaSeasonsJson } from "./duplicate-merge-policy.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import { isUuid, loadActiveAssociationsWithSegments } from "./media-service.ts";
import { REVIEW_ALERT_TYPES } from "./tmdb-sync.ts";

export type SegmentCorrectionErrorCode =
  | "INVALID_ASSOCIATION_ID"
  | "INVALID_SEASON"
  | "INVALID_EPISODE_RANGE"
  | "EPISODE_RANGE_NEEDS_ONE_SEGMENT"
  | "REASON_REQUIRED"
  | "ASSOCIATION_NOT_FOUND"
  | "ASSOCIATION_DELISTED"
  | "ASSOCIATION_CHANGED"
  | "ASSOCIATION_LOCKED"
  | "MEDIA_CHANGED"
  | "MEDIA_MERGED"
  | "MEDIA_BASELINE_REQUIRED"
  | "SEASON_NOT_IN_MEDIA"
  | "NO_SEGMENTS_ON_SEASON"
  | "SEGMENT_OUTSIDE_SEASON"
  | "SEGMENTS_UNCHANGED"
  | "SEGMENT_OVERLAP";

export class SegmentCorrectionError extends Error {
  readonly code: SegmentCorrectionErrorCode;
  readonly status: number;
  readonly details?: SegmentValidationError[];

  constructor(
    code: SegmentCorrectionErrorCode,
    status: number,
    message: string,
    details?: SegmentValidationError[],
  ) {
    super(message);
    this.name = "SegmentCorrectionError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface MoveAssociationSegmentsInput {
  associationId: string;
  /** Season the segments sit on now, in whatever baseline they were stored with. */
  fromSeason: number;
  /** A season of the media's own season structure (its baseline's numbering). */
  toSeason: number;
  /**
   * For a background job that proved `toSeason` is a season the catalog doesn't list yet (#550):
   * it need not be in the media's season structure. The moved segments stay flagged.
   */
  unlistedSeason?: boolean;
  /** null: no account, a background job's correction (#309). */
  actorUserId: string | null;
  /** Why the coordinates were wrong and which rule fix goes with it; stored on the revision. */
  reason: string;
  /**
   * The moved segment's new episodes on `toSeason`, when the season number alone is not the fix: a
   * 年番's own episodes 1–52 that are the show's 53–104 in one TMDB season (#241). Only for an
   * association with exactly one segment on `fromSeason`. Absent: episode positions stay.
   */
  episodeRange?: SegmentEpisodeRangeInput | null;
  /**
   * For a background job that read the association earlier: move only if its current revision is
   * still this one, otherwise `ASSOCIATION_CHANGED`.
   */
  expectedRevisionId?: string | null;
  /** Refuse a locked association (`ASSOCIATION_LOCKED`): no automatic path changes one (ADR 0004 §3). */
  refuseLocked?: boolean;
  /**
   * The placement itself leaves the positions unverified: every moved segment stays flagged
   * `needs_review`, even one within the season's count (#386: an entry with one episode more than
   * its season, `one_episode_fewer`).
   */
  keepNeedsReview?: boolean;
  /**
   * For a background job that planned the move from the media's baseline and seasons as it read
   * them: move only if they are still the same, otherwise `MEDIA_CHANGED`. A TMDB sync rewrites
   * `media.seasons` without touching the association's revision.
   */
  expectedMedia?: {
    baseline: unknown;
    seasons: unknown;
    verifyPlacement?: (trx: Transaction<Database>) => Promise<boolean>;
  };
  now?: Date;
}

export interface SegmentEpisodeRangeInput {
  episodeStart: number;
  /** null: open-ended. */
  episodeEnd: number | null;
  /** Position of `episodeStart` in the association's own list; null keeps the current one. */
  targetEpisodeStart?: number | null;
  /**
   * The entry's episodes are the season's in parts, without one-to-one positions: a Douban entry
   * of 20 集 that TMDB lists as 39 short episodes (#225, #309). Absent: linear.
   */
  nonLinear?: boolean;
}

/** Why an episode range is malformed, or null. */
function episodeRangeError(range: SegmentEpisodeRangeInput): string | null {
  const positive = (v: number) => Number.isInteger(v) && v >= 1;
  if (!positive(range.episodeStart)) return "episodeStart must be an integer >= 1";
  if (
    range.episodeEnd !== null &&
    (!positive(range.episodeEnd) || range.episodeEnd < range.episodeStart)
  )
    return "episodeEnd must be null or an integer >= episodeStart";
  const target = range.targetEpisodeStart ?? null;
  if (target !== null && !positive(target)) return "targetEpisodeStart must be an integer >= 1";
  return null;
}

export interface MoveAssociationSegmentsResult {
  associationId: string;
  mediaId: string;
  revisionId: string;
  revisionNumber: number;
  baseline: BaselineSource;
  movedSegmentCount: number;
  previousSegments: NormalizedSegment[];
  segments: NormalizedSegment[];
  /** Open `segments_needs_review` alerts closed because the media has no flagged segments left. */
  resolvedAlertCount: number;
}

async function loadAssociation(
  trx: Transaction<Database>,
  associationId: string,
  forUpdate: boolean,
) {
  const query = trx
    .selectFrom("associations")
    .select([
      "id",
      "media_id",
      "namespace",
      "native_id",
      "variant_id",
      "status",
      "is_external_id",
      "locked",
      "current_revision_id",
    ])
    .where("id", "=", associationId);
  return (forUpdate ? query.forUpdate() : query).executeTakeFirst();
}

async function loadSegmentsInTx(
  trx: Transaction<Database>,
  associationId: string,
): Promise<NormalizedSegment[]> {
  const rows = await trx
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
    .where("association_id", "=", associationId)
    .orderBy("season", "asc")
    .orderBy("episode_start", "asc")
    .orderBy("id", "asc")
    .execute();
  return rows.map((row) => ({
    season: row.season,
    episodeStart: row.episode_start,
    episodeEnd: row.episode_end,
    targetEpisodeStart: row.target_episode_start,
    baseline: row.baseline,
    nonLinear: Boolean(row.non_linear),
    needsReview: Boolean(row.needs_review),
  }));
}

function sortSegments(segments: NormalizedSegment[]): NormalizedSegment[] {
  return [...segments].sort(
    (a, b) =>
      a.season - b.season ||
      a.episodeStart - b.episodeStart ||
      (a.episodeEnd ?? Number.POSITIVE_INFINITY) - (b.episodeEnd ?? Number.POSITIVE_INFINITY),
  );
}

function sameSegment(a: NormalizedSegment, b: NormalizedSegment): boolean {
  return (
    a.season === b.season &&
    a.episodeStart === b.episodeStart &&
    a.episodeEnd === b.episodeEnd &&
    a.targetEpisodeStart === b.targetEpisodeStart &&
    a.baseline === b.baseline &&
    a.nonLinear === b.nonLinear &&
    a.needsReview === b.needsReview
  );
}

function episodeRange(seg: NormalizedSegment): string {
  return seg.episodeEnd === null
    ? `${seg.episodeStart}..`
    : `${seg.episodeStart}..${seg.episodeEnd}`;
}

/**
 * Same season in the same baseline and intersecting episode runs; an open end runs to infinity. A
 * season number means nothing across baselines: an older entry left on its own `season 1 / douban`
 * on a TMDB-baseline series is not TMDB's S1 (#306, #309).
 */
function segmentsOverlap(a: NormalizedSegment, b: NormalizedSegment): boolean {
  return (
    a.season === b.season &&
    a.baseline === b.baseline &&
    a.episodeStart <= (b.episodeEnd ?? Number.POSITIVE_INFINITY) &&
    b.episodeStart <= (a.episodeEnd ?? Number.POSITIVE_INFINITY)
  );
}

/** Whether `inner` covers no episode `outer` doesn't, on the same season. */
function segmentsWithin(inner: NormalizedSegment, outer: NormalizedSegment): boolean {
  return (
    inner.season === outer.season &&
    inner.episodeStart >= outer.episodeStart &&
    (outer.episodeEnd === null ||
      (inner.episodeEnd !== null && inner.episodeEnd <= outer.episodeEnd))
  );
}

/** What a background job read before it decided on a correction (see `MoveAssociationSegmentsInput`). */
type CorrectionGuards = Pick<
  MoveAssociationSegmentsInput,
  "expectedRevisionId" | "refuseLocked" | "expectedMedia"
>;

/**
 * Locks the association a correction rewrites and its media, and checks both can still be
 * corrected as the caller read them; it throws before writing anything.
 */
async function lockForCorrectionInTx(
  trx: Transaction<Database>,
  associationId: string,
  input: CorrectionGuards,
) {
  // Take the same advisory locks as approval, in the same order, before any row lock.
  const peek = await loadAssociation(trx, associationId, false);
  if (!peek || peek.is_external_id) {
    throw new SegmentCorrectionError(
      "ASSOCIATION_NOT_FOUND",
      404,
      `Association not found: ${associationId}`,
    );
  }
  await acquireAdvisoryLock(
    trx,
    ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE,
    `${peek.media_id}:${peek.namespace}`,
  );
  if (peek.variant_id) {
    await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.VARIANT, peek.variant_id);
  }
  await acquireAdvisoryLock(
    trx,
    ADVISORY_LOCK_CLASSES.COLLECTION,
    `${peek.namespace}:${peek.native_id}`,
  );

  // Media before association, as mergeMedia does, so a concurrent merge waits instead of deadlocking.
  const mediaQuery = trx
    .selectFrom("media")
    .select(["id", "baseline", "seasons", "merged_into_media_id"])
    .where("id", "=", peek.media_id);
  const media = await (
    input.expectedMedia?.verifyPlacement ? mediaQuery.forUpdate() : mediaQuery.forShare()
  ).executeTakeFirstOrThrow();
  const association = await loadAssociation(trx, associationId, true);
  if (!association || association.is_external_id) {
    throw new SegmentCorrectionError(
      "ASSOCIATION_NOT_FOUND",
      404,
      `Association not found: ${associationId}`,
    );
  }
  if (
    association.media_id !== peek.media_id ||
    association.variant_id !== peek.variant_id ||
    association.namespace !== peek.namespace
  ) {
    throw new SegmentCorrectionError(
      "ASSOCIATION_CHANGED",
      409,
      "The association moved while it was being edited; retry",
    );
  }
  if (
    input.expectedRevisionId !== undefined &&
    association.current_revision_id !== input.expectedRevisionId
  ) {
    throw new SegmentCorrectionError(
      "ASSOCIATION_CHANGED",
      409,
      "The association has a newer revision than the one read; read it again",
    );
  }
  if (input.refuseLocked && association.locked) {
    throw new SegmentCorrectionError("ASSOCIATION_LOCKED", 409, "The association is locked");
  }
  if (
    input.expectedMedia !== undefined &&
    (media.baseline !== input.expectedMedia.baseline ||
      JSON.stringify(media.seasons) !== JSON.stringify(input.expectedMedia.seasons) ||
      (input.expectedMedia.verifyPlacement && !(await input.expectedMedia.verifyPlacement(trx))))
  ) {
    throw new SegmentCorrectionError(
      "MEDIA_CHANGED",
      409,
      "The placement evidence changed since it was read; read it again",
    );
  }
  if (association.status === "delisted") {
    throw new SegmentCorrectionError(
      "ASSOCIATION_DELISTED",
      409,
      "A delisted association has no segments to move",
    );
  }

  if (media.merged_into_media_id !== null) {
    throw new SegmentCorrectionError(
      "MEDIA_MERGED",
      409,
      `The association's media ${media.id} is merged into ${media.merged_into_media_id}`,
    );
  }
  if (media.baseline === null) {
    throw new SegmentCorrectionError(
      "MEDIA_BASELINE_REQUIRED",
      409,
      "Media without a baseline cannot have segmented associations",
    );
  }
  const baseline: BaselineSource = media.baseline;
  return { association, media, baseline };
}

/**
 * Writes a correction's segments with their revision, closes the media's `segments_needs_review`
 * alerts once nothing is flagged, and settles the demands of the seasons the segments left
 * (`left`) or cover now (`covered`).
 */
async function writeCorrectedSegmentsInTx(
  trx: Transaction<Database>,
  input: {
    association: NonNullable<Awaited<ReturnType<typeof loadAssociation>>>;
    segments: readonly NormalizedSegment[];
    left: number;
    covered: { season: number; segments: NormalizedSegment[] };
    actorUserId: string | null;
    reason: string;
    now: Date;
  },
) {
  const { association, reason, now } = input;
  await trx.deleteFrom("segments").where("association_id", "=", association.id).execute();
  await trx
    .insertInto("segments")
    .values(
      input.segments.map((seg) => ({
        association_id: association.id,
        season: seg.season,
        episode_start: seg.episodeStart,
        episode_end: seg.episodeEnd,
        target_episode_start: seg.targetEpisodeStart,
        baseline: seg.baseline,
        non_linear: seg.nonLinear,
        needs_review: seg.needsReview,
        updated_at: now,
      })),
    )
    .execute();

  const latest = await trx
    .selectFrom("association_revisions")
    .select(["id", "revision_number", "status", "change_request_id", "restored_from_revision_id"])
    .where("association_id", "=", association.id)
    .orderBy("revision_number", "desc")
    .limit(1)
    .executeTakeFirst();
  const revisionNumber = (latest?.revision_number ?? 0) + 1;
  // A correction changes coordinates, not who approved the association: point at the approval
  // revision that stands now, as a restore does, so revoking that change request still finds it.
  const approvalRevisionId =
    association.status === "confirmed" && latest?.status === "confirmed"
      ? (latest.restored_from_revision_id ?? (latest.change_request_id ? latest.id : null))
      : null;
  const revision = await trx
    .insertInto("association_revisions")
    .values({
      association_id: association.id,
      revision_number: revisionNumber,
      change_request_id: null,
      restored_from_revision_id: approvalRevisionId,
      variant_id: association.variant_id,
      status: association.status,
      segments: JSON.stringify(input.segments),
      actor_user_id: input.actorUserId,
      reason,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await trx
    .updateTable("associations")
    .set({ current_revision_id: revision.id, updated_at: now })
    .where("id", "=", association.id)
    .execute();

  // The segments_needs_review alert asks for exactly this; close it once nothing is flagged.
  let resolvedAlertCount = 0;
  const stillFlagged = await trx
    .selectFrom("segments")
    .innerJoin("associations", "associations.id", "segments.association_id")
    .select("segments.id")
    .where("associations.media_id", "=", association.media_id)
    .where("associations.status", "!=", "delisted")
    .where("segments.needs_review", "=", true)
    .limit(1)
    .executeTakeFirst();
  if (!stillFlagged) {
    const resolved = await trx
      .updateTable("review_alerts")
      .set({ status: "resolved", resolved_at: now, resolved_by_user_id: input.actorUserId })
      .where("media_id", "=", association.media_id)
      .where("alert_type", "=", REVIEW_ALERT_TYPES.SEGMENTS_NEEDS_REVIEW)
      .where("status", "=", "open")
      .returning("id")
      .execute();
    resolvedAlertCount = resolved.length;
  }

  // The target season may be covered now; the season the segments left may not be (#228).
  const namespaceGroup = getNamespaceGroup(association.namespace);
  if (namespaceGroup === "catalog") {
    await fulfillCoveredCatalogDemandsInTx(trx, { mediaId: association.media_id, now });
  } else if (association.status === "confirmed") {
    await fulfillCoveredDemandsForAssociationInTx(trx, {
      mediaId: association.media_id,
      namespace: association.namespace,
      segments: input.covered.segments,
      now,
    });
  }
  await reopenDemandsAfterSegmentMoveInTx(trx, {
    mediaId: association.media_id,
    seasons: [input.left],
    namespaceGroup,
    now,
  });
  // A confirmed Douban subject's platform list also counts toward platform coverage (#130): the
  // season it moved to now wants those platforms too, and the season it left no longer does (#232).
  if (association.namespace === "douban" && association.status === "confirmed") {
    await reopenDemandsAfterSegmentMoveInTx(trx, {
      mediaId: association.media_id,
      seasons: [input.left, input.covered.season],
      namespaceGroup: "platform",
      now,
    });
    await fulfillCoveredGroupDemandsInTx(trx, {
      mediaId: association.media_id,
      namespaceGroup: "platform",
      now,
    });
  }

  return { revisionId: revision.id, revisionNumber, resolvedAlertCount };
}

/**
 * Moves an association's segments from one season onto a season the media already has, in the
 * media's baseline, and records the result as a new revision (#212). It is the reviewers' formal
 * correction path for coordinates a merge or baseline switch left wrong, so nobody has to write
 * `segments` directly. Episode positions and the page mapping are kept; only season and baseline
 * change, unless `episodeRange` gives the one moved segment new linear episodes (#241: a Douban
 * 年番 whose own 1–52 are the parent's S1 E53–104; `fromSeason` may equal `toSeason` then, to bound
 * an open end such as 年番1's S1 E1.. to E1–52). A moved segment stays flagged `needs_review` unless it has an explicit end that lies
 * within the season's known episode count (and `keepNeedsReview` is unset); an open-ended segment
 * always stays flagged. A move
 * can't take episodes another association (or the association's other seasons) already holds;
 * overlaps that were there before the move, among untouched entries, don't block it.
 */
export async function moveAssociationSegments(
  db: Db,
  input: MoveAssociationSegmentsInput,
): Promise<MoveAssociationSegmentsResult> {
  return db.transaction().execute((trx) => moveAssociationSegmentsInTx(trx, input));
}

/** `moveAssociationSegments` in the caller's transaction; it throws before writing anything. */
export async function moveAssociationSegmentsInTx(
  trx: Transaction<Database>,
  input: MoveAssociationSegmentsInput,
): Promise<MoveAssociationSegmentsResult> {
  const associationId = input.associationId.trim();
  if (!isUuid(associationId)) {
    throw new SegmentCorrectionError(
      "INVALID_ASSOCIATION_ID",
      400,
      "associationId must be a valid UUID",
    );
  }
  for (const [name, value] of [
    ["fromSeason", input.fromSeason],
    ["toSeason", input.toSeason],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw new SegmentCorrectionError(
        "INVALID_SEASON",
        400,
        `${name} must be an integer >= 0, got ${String(value)}`,
      );
    }
  }
  const reason = input.reason.trim();
  if (reason.length === 0) {
    throw new SegmentCorrectionError(
      "REASON_REQUIRED",
      400,
      "reason is required: say why the coordinates were wrong and which rule fix goes with it",
    );
  }
  const range = input.episodeRange ?? null;
  const rangeError = range && episodeRangeError(range);
  if (rangeError) {
    throw new SegmentCorrectionError("INVALID_EPISODE_RANGE", 400, rangeError);
  }
  const now = input.now ?? new Date();

  const { association, media, baseline } = await lockForCorrectionInTx(trx, associationId, input);
  const seasons = parseMediaSeasonsJson(media.seasons);
  const target = seasons.find((s) => s.season === input.toSeason);
  if (!target && !input.unlistedSeason) {
    const known = seasons.map((s) => s.season).join(", ") || "none";
    throw new SegmentCorrectionError(
      "SEASON_NOT_IN_MEDIA",
      400,
      `Season ${input.toSeason} is not in the media's ${baseline} season structure (seasons: ${known})`,
    );
  }

  const previousSegments = await loadSegmentsInTx(trx, association.id);
  const toMove = previousSegments.filter((seg) => seg.season === input.fromSeason);
  if (toMove.length === 0) {
    throw new SegmentCorrectionError(
      "NO_SEGMENTS_ON_SEASON",
      404,
      `Association ${association.id} has no segments on season ${input.fromSeason}`,
    );
  }
  if (range && toMove.length !== 1) {
    throw new SegmentCorrectionError(
      "EPISODE_RANGE_NEEDS_ONE_SEGMENT",
      409,
      `An episode range rewrites one segment; association ${association.id} has ${toMove.length} on season ${input.fromSeason}`,
    );
  }

  const knownCount = target && target.episodeCount > 0 ? target.episodeCount : null;
  const moved = toMove.map((current): NormalizedSegment => {
    const seg: NormalizedSegment = range
      ? {
          ...current,
          episodeStart: range.episodeStart,
          episodeEnd: range.episodeEnd,
          targetEpisodeStart: range.targetEpisodeStart ?? current.targetEpisodeStart,
          nonLinear: range.nonLinear ?? false,
        }
      : current;
    if (knownCount !== null && seg.episodeStart > knownCount) {
      throw new SegmentCorrectionError(
        "SEGMENT_OUTSIDE_SEASON",
        409,
        `Episode ${seg.episodeStart} is past the end of season ${input.toSeason} (${knownCount} episodes)`,
      );
    }
    // Confident only when the whole run lies inside the episodes the catalog lists; an airing
    // season that hasn't listed them all yet keeps the flag, so clients trust only the page.
    // An open end (`episodeEnd === null`) runs past any known count, so it is never verified
    // here and keeps the flag; otherwise episodes after the count would resolve as mapped.
    const fits =
      !input.keepNeedsReview &&
      knownCount !== null &&
      seg.episodeEnd !== null &&
      seg.episodeEnd <= knownCount;
    return { ...seg, season: input.toSeason, baseline, needsReview: !fits };
  });
  const kept = previousSegments.filter((seg) => seg.season !== input.fromSeason);
  const nextSegments = sortSegments([...kept, ...moved]);
  if (
    nextSegments.length === previousSegments.length &&
    nextSegments.every((seg, i) => sameSegment(seg, previousSegments[i]!))
  ) {
    throw new SegmentCorrectionError(
      "SEGMENTS_UNCHANGED",
      400,
      `The segments are already on season ${input.toSeason} in ${baseline}`,
    );
  }

  // Exclusive scopes: a platform variant, or the catalog namespace on this media. Only overlaps
  // the move introduces count: a merge can leave several entries on the same season, and each
  // has to be movable on its own while the others still overlap there.
  const siblings = association.variant_id
    ? await loadActiveAssociationsWithSegments(trx, {
        variantId: association.variant_id,
        excludeAssociationId: association.id,
      })
    : await loadActiveAssociationsWithSegments(trx, {
        mediaId: association.media_id,
        catalogNamespace: association.namespace,
        excludeAssociationId: association.id,
      });
  const hierarchical = getNamespaceCapabilities(association.namespace).allowHierarchicalScopes;
  const others = [
    { associationId: association.id, segments: kept },
    ...(hierarchical ? [] : siblings.map((a) => ({ associationId: a.id, segments: a.segments }))),
  ];
  const overlaps: SegmentValidationError[] = [];
  for (const [segmentIndex, seg] of moved.entries()) {
    // Narrowing a segment in place adds no overlap: 年番1's open S1 E1.. bounded to E1–52 while a
    // merged 年番2 still sits on E1–52 (#241) must stay possible, or neither could be fixed.
    const before = toMove[segmentIndex]!;
    const narrowed = segmentsWithin(seg, before);
    for (const other of others) {
      const hit = other.segments.find(
        (o) => segmentsOverlap(seg, o) && !(narrowed && segmentsOverlap(before, o)),
      );
      if (!hit) continue;
      overlaps.push({
        code: "OVERLAPPING_VARIANT_SEGMENTS",
        message: `Overlapping segments in season ${seg.season}: [${episodeRange(hit)}] of association ${other.associationId} overlaps [${episodeRange(seg)}]`,
        associationId: association.id,
        segmentIndex,
      });
    }
  }
  if (overlaps.length > 0) {
    throw new SegmentCorrectionError("SEGMENT_OVERLAP", 409, overlaps[0]!.message, overlaps);
  }
  // Shared collections compare page ranges, which a move keeps; still refuse to make them invalid.
  const sameCollection = await loadActiveAssociationsWithSegments(trx, {
    collection: { namespace: association.namespace, nativeId: association.native_id },
    excludeAssociationId: association.id,
  });
  const collectionCheck = (segments: NormalizedSegment[]) =>
    validateSharedCollectionSegments([
      ...sameCollection.map((a) => ({
        mediaId: a.mediaId,
        associationId: a.id,
        segments: a.segments,
      })),
      { mediaId: association.media_id, associationId: association.id, segments },
    ]);
  const collectionAfter = collectionCheck(nextSegments);
  if (!collectionAfter.valid && collectionCheck(previousSegments).valid) {
    throw new SegmentCorrectionError(
      "SEGMENT_OVERLAP",
      409,
      collectionAfter.errors[0]!.message,
      collectionAfter.errors,
    );
  }

  const { revisionId, revisionNumber, resolvedAlertCount } = await writeCorrectedSegmentsInTx(trx, {
    association,
    segments: nextSegments,
    left: input.fromSeason,
    covered: { season: input.toSeason, segments: moved },
    actorUserId: input.actorUserId,
    reason,
    now,
  });

  return {
    associationId: association.id,
    mediaId: association.media_id,
    revisionId,
    revisionNumber,
    baseline,
    movedSegmentCount: moved.length,
    previousSegments,
    segments: nextSegments,
    resolvedAlertCount,
  };
}

/**
 * Drops an association's segments on `season`, where its other segments say where those episodes
 * are (#550), and records the rest as a new revision. For a background job that proved it from the
 * association and media as it read them: any change since, or a lock, refuses it.
 */
export async function dropAssociationSeasonInTx(
  trx: Transaction<Database>,
  input: Required<Pick<MoveAssociationSegmentsInput, "expectedRevisionId" | "expectedMedia">> & {
    associationId: string;
    season: number;
    /** The season the association's remaining segments are on. */
    keptSeason: number;
    reason: string;
    now: Date;
  },
): Promise<{ revisionId: string; segments: NormalizedSegment[] }> {
  const { association } = await lockForCorrectionInTx(trx, input.associationId, {
    expectedRevisionId: input.expectedRevisionId,
    expectedMedia: input.expectedMedia,
    refuseLocked: true,
  });
  const previous = await loadSegmentsInTx(trx, association.id);
  const segments = previous.filter((seg) => seg.season !== input.season);
  if (segments.length === previous.length || !segments.some((s) => s.season === input.keptSeason))
    throw new SegmentCorrectionError(
      "ASSOCIATION_CHANGED",
      409,
      `Association ${association.id} no longer has segments on both seasons ${input.season} and ${input.keptSeason}`,
    );
  const { revisionId } = await writeCorrectedSegmentsInTx(trx, {
    association,
    segments,
    left: input.season,
    covered: {
      season: input.keptSeason,
      segments: segments.filter((s) => s.season === input.keptSeason),
    },
    actorUserId: null,
    reason: input.reason,
    now: input.now,
  });
  return { revisionId, segments };
}
