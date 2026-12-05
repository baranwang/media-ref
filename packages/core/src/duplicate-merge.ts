import {
  formatExternalKey,
  isCatalogNamespace,
  isExternalIdNamespace,
  type ExternalIdNamespace,
  type MediaType,
} from "@media-ref/client";
import type { AssociationNamespaceRow, Database, Db, JsonObject } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import {
  buildCatalogTargetSnapshotFromTmdb,
  parseCatalogTargetKey,
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
} from "./catalog-gateway.ts";
import {
  areMediaSnapshotsCompatibleForAutoMerge,
  doesCatalogTargetMatchMediaSnapshot,
  loadMediaMergeCandidateSnapshotInTx,
  resolveCanonicalMediaIdInTx,
  titlesWithoutPlacedSeasonNumber,
  verifyAutoMergeEligibilityInTx,
  type CatalogEntryRange,
  type MergeCandidateMediaSnapshot,
  type TmdbSeasonEpisodes,
  type TmdbSeasonStructure,
} from "./duplicate-merge-policy.ts";
import { fulfillCoveredCatalogDemandsInTx } from "./demands.ts";
import { isUuid } from "./media-service.ts";
import type { OutboundClient } from "./outbound.ts";
import {
  createTmdbGateway,
  parseTmdbNativeId,
  type TmdbGateway,
  type TmdbGatewayConfig,
} from "./tmdb.ts";
import {
  MediaSyncError,
  mergeMediaInTx,
  REVIEW_ALERT_TYPES,
  type MergeMediaResult,
} from "./tmdb-sync.ts";

export interface VerifyAndAutoMergeDuplicateInput {
  mediaIdA: string;
  mediaIdB: string;
  actorUserId: string | null;
  reason: string;
  extraTitlesByMediaId?: ReadonlyMap<string, readonly (string | null | undefined)[]>;
  acquireMergeLocks?: boolean;
  /** A per-season entry's episode range in the other media's season, verified upstream (#241). */
  catalogEntryPlacement?: CatalogEntryRange | null;
  /** TMDB's season structure for the series the target may hold, as fetched upstream (#262). */
  targetTmdbSeasons?: TmdbSeasonStructure | null;
  /** TMDB's air dates for the season a later season's entry may be placed in (#318). */
  targetSeasonEpisodes?: TmdbSeasonEpisodes | null;
  now?: Date;
}

export type AutoMergeDuplicateResult =
  | {
      merged: true;
      sourceMediaId: string;
      targetMediaId: string;
      mergeResult: MergeMediaResult;
      matchingExternalIds: Array<{ namespace: ExternalIdNamespace; nativeId: string }>;
      sharedCollections: Array<{ namespace: AssociationNamespaceRow; nativeId: string }>;
    }
  | {
      merged: false;
      blockReason: string;
      sourceMediaId?: string;
      targetMediaId?: string;
      details: Record<string, unknown>;
    };

export interface VerifyAndAutoMergeWithCatalogInput extends Omit<
  VerifyAndAutoMergeDuplicateInput,
  "acquireMergeLocks"
> {
  /** The live catalog association that identified this pair, if applicable. */
  sharedCatalog?: { namespace: AssociationNamespaceRow; nativeId: string };
  outbound?: OutboundClient;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  catalogConfig?: CatalogGatewayConfig;
}

export interface ConvergeDuplicateMediaOptions {
  actorUserId?: string | null;
  batchSize?: number;
  outbound?: OutboundClient;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  catalogConfig?: CatalogGatewayConfig;
  now?: Date;
}

export interface ConvergeDuplicateMediaResult {
  inspectedPairs: number;
  mergedCount: number;
  skippedCount: number;
  mergedPairs: Array<{ sourceMediaId: string; targetMediaId: string; reason: string }>;
}

type MergeGuard = (
  trx: Transaction<Database>,
  source: MergeCandidateMediaSnapshot,
  target: MergeCandidateMediaSnapshot,
  /** The target season the source's own season 1 lands on, or null. */
  placedSeason: number | null,
) => Promise<string | null>;

function blocked(blockReason: string) {
  return { merged: false as const, blockReason, details: {} };
}

/**
 * Verifies identity + snapshot compatibility and executes `mergeMediaInTx` atomically
 * when two media are confirmed duplicates.
 */
export async function verifyAndAutoMergeDuplicateMediaInTx(
  trx: Transaction<Database>,
  input: VerifyAndAutoMergeDuplicateInput,
  guard?: MergeGuard,
): Promise<AutoMergeDuplicateResult> {
  const now = input.now ?? new Date();
  const eligibility = await verifyAutoMergeEligibilityInTx(trx, {
    mediaIdA: input.mediaIdA,
    mediaIdB: input.mediaIdB,
    extraTitlesByMediaId: input.extraTitlesByMediaId,
    acquireMergeLocks: input.acquireMergeLocks,
    catalogEntryPlacement: input.catalogEntryPlacement ?? null,
    targetTmdbSeasons: input.targetTmdbSeasons ?? null,
    targetSeasonEpisodes: input.targetSeasonEpisodes ?? null,
  });

  if (!eligibility.eligible) {
    return {
      merged: false,
      blockReason: eligibility.blockReason,
      ...(eligibility.sourceMediaId !== undefined
        ? { sourceMediaId: eligibility.sourceMediaId }
        : {}),
      ...(eligibility.targetMediaId !== undefined
        ? { targetMediaId: eligibility.targetMediaId }
        : {}),
      details: eligibility.details,
    };
  }

  const reason = await guard?.(
    trx,
    eligibility.source,
    eligibility.target,
    eligibility.placedSeason,
  );
  if (reason) return blocked(reason);

  // A seed the check chose to delist was confirmed or changed before the merge locked it (#317):
  // nothing was written yet. Report it like a block, which leaves an alert open for its retry
  // to check again.
  let mergeResult: MergeMediaResult;
  try {
    mergeResult = await mergeMediaInTx(trx, {
      sourceMediaId: eligibility.sourceMediaId,
      targetMediaId: eligibility.targetMediaId,
      actorUserId: input.actorUserId,
      reason: input.reason,
      ...(eligibility.catalogEntryRange
        ? {
            targetSeason: eligibility.catalogEntryRange.season,
            targetEpisodeStart: eligibility.catalogEntryRange.firstEpisode,
          }
        : {}),
      targetTmdbSeasons: input.targetTmdbSeasons ?? null,
      displacedSeedAssociationIds: eligibility.displacedSeedAssociationIds,
      now,
    });
  } catch (error) {
    if (error instanceof MediaSyncError && error.code === "DISPLACED_SEED_CHANGED")
      return {
        merged: false,
        blockReason: "displaced_seed_changed",
        sourceMediaId: eligibility.sourceMediaId,
        targetMediaId: eligibility.targetMediaId,
        details: { displacedSeedAssociationIds: eligibility.displacedSeedAssociationIds },
      };
    throw error;
  }

  await fulfillCoveredCatalogDemandsInTx(trx, {
    mediaId: mergeResult.targetMediaId,
    now,
  });

  return {
    merged: true,
    sourceMediaId: mergeResult.sourceMediaId,
    targetMediaId: mergeResult.targetMediaId,
    mergeResult,
    matchingExternalIds: eligibility.matchingExternalIds,
    sharedCollections: eligibility.sharedCollections,
  };
}

function attemptAutoMerge(db: Db, input: VerifyAndAutoMergeDuplicateInput, guard?: MergeGuard) {
  const tx = db.transaction();
  return (guard ? tx.setIsolationLevel("repeatable read") : tx)
    .execute((trx) => verifyAndAutoMergeDuplicateMediaInTx(trx, input, guard))
    .catch((error: unknown) => {
      // A concurrent change to evidence can abort a locking read. Don't abandon the rest of the batch.
      if (
        guard &&
        error instanceof Error &&
        "code" in error &&
        (error.code === "40001" || error.code === "40P01")
      ) {
        return blocked("concurrent_update");
      }
      throw error;
    });
}

/** Probe one shared catalog pair on the request path; cron's keyset cursor covers the rest. */
export async function findSharedCatalogDuplicateMediaIdsInTx(
  trx: Transaction<Database>,
  mediaId: string,
): Promise<Array<{ otherMediaId: string; namespace: AssociationNamespaceRow; nativeId: string }>> {
  const canonicalId = await resolveCanonicalMediaIdInTx(trx, mediaId);
  if (!canonicalId) return [];
  return trx
    .selectFrom("associations as own")
    .innerJoin("associations as peer", (join) =>
      join
        .onRef("peer.namespace", "=", "own.namespace")
        .onRef("peer.native_id", "=", "own.native_id"),
    )
    .innerJoin("media as m", "m.id", "peer.media_id")
    .select(["m.id as otherMediaId", "own.namespace as namespace", "own.native_id as nativeId"])
    .where("own.media_id", "=", canonicalId)
    .where("m.id", "!=", canonicalId)
    .where("m.merged_into_media_id", "is", null)
    .where("own.namespace", "in", ["douban", "bangumi"])
    .where("own.is_external_id", "=", false)
    .where("peer.is_external_id", "=", false)
    .where("own.status", "in", ["confirmed", "seed_unconfirmed"])
    .where("own.needs_review", "=", false)
    .where("peer.status", "in", ["confirmed", "seed_unconfirmed"])
    .where("peer.needs_review", "=", false)
    .orderBy("m.created_at")
    .orderBy("m.id")
    .orderBy("own.id")
    .limit(1)
    .execute();
}

async function fetchExtraAliasesForMerge(
  db: Db,
  options: VerifyAndAutoMergeWithCatalogInput,
  outbound: OutboundClient,
): Promise<Map<string, string[]>> {
  const { mediaIdA, mediaIdB } = options;
  const catalogConfig = {
    ...options.catalogConfig,
    tmdb: options.tmdbConfig ?? options.catalogConfig?.tmdb,
    tmdbGateway: options.tmdbGateway ?? options.catalogConfig?.tmdbGateway,
  };
  const extra = new Map<string, string[]>();
  const loaded = await db.transaction().execute(async (trx) => {
    const [snapA, snapB] = await Promise.all([
      loadMediaMergeCandidateSnapshotInTx(trx, mediaIdA),
      loadMediaMergeCandidateSnapshotInTx(trx, mediaIdB),
    ]);
    if (!snapA || !snapB) {
      return null;
    }
    const tmdbItems: Array<{ key: string; mediaIds: string[] }> = [];
    const tmdbA = snapA.externalIds.find((e) => e.namespace === "tmdb" && e.status === "confirmed");
    const tmdbB = snapB.externalIds.find((e) => e.namespace === "tmdb" && e.status === "confirmed");
    if (tmdbA) {
      tmdbItems.push({
        key: formatExternalKey({ namespace: "tmdb", nativeId: tmdbA.nativeId }),
        mediaIds: [snapA.id],
      });
    }
    if (tmdbB && (!tmdbA || tmdbB.nativeId !== tmdbA.nativeId)) {
      tmdbItems.push({
        key: formatExternalKey({ namespace: "tmdb", nativeId: tmdbB.nativeId }),
        mediaIds: [snapB.id],
      });
    }

    const sharedCatalogKeys: string[] = [];
    const seenShared = new Set<string>();
    for (const aAssoc of snapA.associations) {
      if (
        !isCatalogNamespace(aAssoc.namespace) ||
        (options.sharedCatalog &&
          (aAssoc.namespace !== options.sharedCatalog.namespace ||
            aAssoc.nativeId !== options.sharedCatalog.nativeId))
      ) {
        continue;
      }
      if (
        snapB.associations.some(
          (bAssoc) => bAssoc.namespace === aAssoc.namespace && bAssoc.nativeId === aAssoc.nativeId,
        )
      ) {
        const key = formatExternalKey({ namespace: aAssoc.namespace, nativeId: aAssoc.nativeId });
        if (!seenShared.has(key)) {
          seenShared.add(key);
          sharedCatalogKeys.push(key);
        }
      }
    }
    return { snapA, snapB, tmdbItems, sharedCatalogKeys };
  });

  if (!loaded) {
    return extra;
  }

  const resolveTitles = (target: {
    snapshot: { title: string; originalTitle: string | null };
    evidence: unknown;
  }): string[] => {
    const ev = target.evidence as {
      aliases?: string[];
      title?: string;
      originalTitle?: string | null;
    };
    return [
      target.snapshot.title,
      target.snapshot.originalTitle,
      ev?.title,
      ev?.originalTitle,
      ...(Array.isArray(ev?.aliases) ? ev.aliases : []),
    ].filter((t): t is string => typeof t === "string" && t.trim().length > 0);
  };

  // 1. Fetch each media's own authoritative TMDB titles first so they belong strictly to that media.
  for (const item of loaded.tmdbItems) {
    try {
      const resolved = await resolveCatalogTargetSnapshot(item.key, outbound, catalogConfig);
      if (resolved.status !== "found") {
        continue;
      }
      const titles = resolveTitles(resolved.target);
      for (const mediaId of item.mediaIds) {
        const list = extra.get(mediaId) ?? [];
        list.push(...titles);
        extra.set(mediaId, list);
      }
    } catch {
      // Best-effort alias enrichment only; verification still rejects safely if aliases are unavailable.
    }
  }

  // 2. For shared catalog entries (including seed_unconfirmed), attribute fetched titles to a side
  //    ONLY when that side independently verifies against the fetched entry (type, year, non-conflicting
  //    external IDs, and either title/alias overlap or ownership of the fetched source key).
  const attributeSharedIfMatched = (
    snap: MergeCandidateMediaSnapshot,
    resolvedTarget: Parameters<typeof doesCatalogTargetMatchMediaSnapshot>[2],
    titles: readonly string[],
  ) => {
    const ownAliases = extra.get(snap.id) ?? [];
    if (doesCatalogTargetMatchMediaSnapshot(snap, ownAliases, resolvedTarget)) {
      extra.set(snap.id, [...ownAliases, ...titles]);
    }
  };

  for (const key of loaded.sharedCatalogKeys) {
    try {
      const resolved = await resolveCatalogTargetSnapshot(key, outbound, catalogConfig);
      if (resolved.status !== "found") {
        continue;
      }
      const titles = resolveTitles(resolved.target);
      const catalogTarget = { ...resolved.target, aliases: titles };
      attributeSharedIfMatched(loaded.snapA, catalogTarget, titles);
      attributeSharedIfMatched(loaded.snapB, catalogTarget, titles);
    } catch {
      // Best-effort alias enrichment only; verification still rejects safely if aliases are unavailable.
    }
  }

  return extra;
}

/**
 * Runs auto-merge verification + execution inside a transaction, falling back to best-effort
 * catalog/TMDB alias fetching outside lock if DB-only titles miss localized translations.
 */
export async function verifyAndAutoMergeDuplicateMedia(
  db: Db,
  input: VerifyAndAutoMergeWithCatalogInput,
): Promise<AutoMergeDuplicateResult> {
  const group = input.sharedCatalog;
  const guard: MergeGuard | undefined =
    group &&
    (async (trx) => {
      const coverage = await trx
        .selectFrom("associations as a")
        .innerJoin("media as m", "m.id", "a.media_id")
        .select("m.id")
        .where("m.id", "in", [input.mediaIdA, input.mediaIdB])
        .where("m.merged_into_media_id", "is", null)
        .where("a.is_external_id", "=", false)
        .where("a.namespace", "=", group.namespace)
        .where("a.native_id", "=", group.nativeId)
        .where("a.status", "in", ["confirmed", "seed_unconfirmed"])
        .where("a.needs_review", "=", false)
        .orderBy("m.id")
        .forUpdate()
        .execute();
      return new Set(coverage.map((row) => row.id)).size === 2 ? null : "stale_merge_evidence";
    });
  const attempt = (extraTitlesByMediaId = input.extraTitlesByMediaId) =>
    attemptAutoMerge(db, { ...input, extraTitlesByMediaId }, guard);
  const firstAttempt = await attempt();

  if (
    firstAttempt.merged ||
    !input.outbound ||
    (firstAttempt.blockReason !== "title_mismatch" && firstAttempt.blockReason !== "missing_titles")
  ) {
    return firstAttempt;
  }

  const fetchedAliases = await fetchExtraAliasesForMerge(db, input, input.outbound);
  if (fetchedAliases.size === 0) {
    return firstAttempt;
  }

  const combinedTitles = new Map<string, (string | null | undefined)[]>();
  if (input.extraTitlesByMediaId) {
    for (const [k, v] of input.extraTitlesByMediaId.entries()) {
      combinedTitles.set(k, [...v]);
    }
  }
  for (const [k, v] of fetchedAliases.entries()) {
    const existing = combinedTitles.get(k) ?? [];
    combinedTitles.set(k, [...existing, ...v]);
  }

  return attempt(combinedTitles);
}

/**
 * Lightweight pre-submission check for catalog `SEGMENT_OVERLAP`: permits submitting `douban`/`bangumi`
 * onto a target media when every overlapping other media is a plausible duplicate candidate rather than
 * an obviously distinct work.
 */
export async function isPlausibleCatalogDuplicateOverlapForSubmit(
  db: Db,
  input: {
    targetMedia: {
      id: string;
      type: MediaType;
      title: string;
      originalTitle: string | null;
      year: number | null;
      seasons: ReturnType<typeof areMediaSnapshotsCompatibleForAutoMerge> extends never
        ? never
        : Parameters<typeof areMediaSnapshotsCompatibleForAutoMerge>[0]["seasons"];
    } | null;
    targetExternalKey: { namespace: string; nativeId: string } | null;
    overlappingMediaIds: readonly string[];
  },
): Promise<boolean> {
  const uniqueOtherIds = [...new Set(input.overlappingMediaIds)];
  if (uniqueOtherIds.length === 0) {
    return false;
  }

  return db.transaction().execute(async (trx) => {
    for (const otherId of uniqueOtherIds) {
      if (input.targetMedia) {
        const snapOther = await loadMediaMergeCandidateSnapshotInTx(trx, otherId);
        if (!snapOther || snapOther.mergedIntoMediaId !== null) {
          return false;
        }
        const snapTarget = await loadMediaMergeCandidateSnapshotInTx(trx, input.targetMedia.id);
        if (!snapTarget || snapTarget.mergedIntoMediaId !== null) {
          return false;
        }
        if (snapOther.type !== snapTarget.type) {
          return false;
        }
        // Reject immediately if both hold different IDs in TMDB/IMDb/TVDB/Trakt.
        for (const ext of snapOther.externalIds) {
          const targetExt = snapTarget.externalIds.find((t) => t.namespace === ext.namespace);
          if (targetExt && targetExt.nativeId !== ext.nativeId) {
            return false;
          }
        }
        // Check coarse year incompatibility when both years exist cleanly; title mismatch still
        // goes through Evidence Gate + approval (or blocks when DB titles differ incompatibly).
        const yearCompat = areMediaSnapshotsCompatibleForAutoMerge(
          { ...snapTarget, title: "placeholder", originalTitle: null },
          { ...snapOther, title: "placeholder", originalTitle: null },
        );
        if (!yearCompat.compatible) {
          return false;
        }
      } else if (input.targetExternalKey) {
        const snapOther = await loadMediaMergeCandidateSnapshotInTx(trx, otherId);
        if (!snapOther || snapOther.mergedIntoMediaId !== null) {
          return false;
        }
        // If uncreated target is an external ID (e.g. tmdb:tv:203483) and overlapping media
        // already holds a DIFFERENT external ID in that namespace, refuse immediately.
        const existingInTargetNs = snapOther.externalIds.find(
          (e) => e.namespace === input.targetExternalKey!.namespace,
        );
        if (
          existingInTargetNs &&
          existingInTargetNs.nativeId !== input.targetExternalKey.nativeId
        ) {
          return false;
        }
      }
    }
    return true;
  });
}

function parseJsonObject(raw: unknown): JsonObject {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as JsonObject;
      }
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as JsonObject;
  }
  return {};
}

interface AlertRow {
  id: string;
  media_id: string | null;
  details: JsonObject;
}

/**
 * Where a conflict recheck finds the TMDB entry both media must match:
 *
 * - `claimant_imdb`: exploration matched it by the claimant's recorded IMDb (`matchedBy.imdb`);
 * - `claimant_tmdb`: the claimant holds the TMDB ID (TMDB sync, or exploration that wrote it and
 *   found only a TVDB/Trakt ID held elsewhere);
 * - `holder`: exploration matched it by titles (`matchedBy.identityChain`) and the other media
 *   holds its TMDB ID or IMDb, so the claimant holds nothing to start from (#225).
 */
type ConflictAnchor = "claimant_imdb" | "claimant_tmdb" | "holder";

function parseConflict(row: AlertRow) {
  const d = row.details;
  const other = d.otherMediaId ?? d.conflictingMediaId;
  if (
    !row.media_id ||
    typeof other !== "string" ||
    !isUuid(other) ||
    other === row.media_id ||
    (d.conflictingMediaId !== undefined && d.conflictingMediaId !== other) ||
    typeof d.namespace !== "string" ||
    !isExternalIdNamespace(d.namespace) ||
    typeof d.nativeId !== "string" ||
    parseCatalogTargetKey(`${d.namespace}:${d.nativeId}`)?.nativeId !== d.nativeId
  ) {
    return null;
  }
  // Exploration starts from the claimant's recorded IMDb, or from the holder's ID when it matched
  // by titles; sync starts from the claimant's current TMDB ID.
  let imdb: string | null = null;
  let anchor: ConflictAnchor;
  const match = d.matchedBy;
  if (d.source === "tmdb_sync") {
    if (d.namespace === "tmdb" || match !== undefined) return null;
    anchor = "claimant_tmdb";
  } else if (d.source !== undefined || !match || typeof match !== "object") {
    return null;
  } else if ("imdb" in match) {
    if (
      d.namespace === "imdb" ||
      typeof match.imdb !== "string" ||
      parseCatalogTargetKey(`imdb:${match.imdb}`)?.nativeId !== match.imdb
    ) {
      return null;
    }
    imdb = match.imdb;
    anchor = "claimant_imdb";
  } else if ("identityChain" in match) {
    if (typeof match.identityChain !== "string" || !match.identityChain.trim()) return null;
    // A TMDB ID or IMDb held elsewhere stops exploration's write; a TVDB or Trakt ID does not,
    // and the claimant then holds the TMDB ID itself.
    anchor = d.namespace === "tmdb" || d.namespace === "imdb" ? "holder" : "claimant_tmdb";
  } else {
    return null;
  }
  // Exploration's verified episode range for a 年番 (#241); a malformed one is ignored, so the
  // retry places the entry by the automatic rules, as before.
  const range = d.catalogEntryPlacement as Record<string, unknown> | undefined;
  const catalogEntryPlacement =
    range &&
    typeof range === "object" &&
    range.mediaId === row.media_id &&
    Number.isInteger(range.season) &&
    (range.season as number) > 0 &&
    Number.isInteger(range.firstEpisode) &&
    (range.firstEpisode as number) > 1
      ? {
          mediaId: row.media_id,
          season: range.season as number,
          firstEpisode: range.firstEpisode as number,
        }
      : null;
  return {
    row,
    mediaId: row.media_id,
    other,
    namespace: d.namespace,
    nativeId: d.nativeId,
    imdb,
    anchor,
    catalogEntryPlacement,
  };
}

type Conflict = NonNullable<ReturnType<typeof parseConflict>>;

/** The held ID itself, when the claimant holds nothing to start from (`holder`). */
async function loadHolderAnchor(db: Db, c: Conflict) {
  const holderQuery = db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .select(["m.id", "m.type", "a.native_id"])
    .where("m.merged_into_media_id", "is", null)
    .where("a.is_external_id", "=", true)
    .where("a.status", "=", "confirmed")
    .where("a.needs_review", "=", false)
    .where("m.id", "=", c.other)
    .where("a.namespace", "=", c.namespace)
    .where("a.native_id", "=", c.nativeId);
  const claimantQuery = db
    .selectFrom("media")
    .select(["id", "type"])
    .where("id", "=", c.mediaId)
    .where("merged_into_media_id", "is", null);
  // Lock in media id order, like the merge itself.
  const ordered = c.mediaId < c.other;
  const locking = db.isTransaction;
  let holder;
  let claimant;
  if (locking && ordered) {
    claimant = await claimantQuery.forUpdate().executeTakeFirst();
    holder = await holderQuery.forUpdate().executeTakeFirst();
  } else if (locking) {
    holder = await holderQuery.forUpdate().executeTakeFirst();
    claimant = await claimantQuery.forUpdate().executeTakeFirst();
  } else {
    [holder, claimant] = await Promise.all([
      holderQuery.executeTakeFirst(),
      claimantQuery.executeTakeFirst(),
    ]);
  }
  return holder && claimant?.type === holder.type ? holder : null;
}

// Both ends must still be confirmed on the original, unredirected media. Never follow an old alert to a third work.
async function loadConflictAnchor(db: Db, c: Conflict) {
  if (c.anchor === "holder") return loadHolderAnchor(db, c);
  const query = db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .select(["m.id", "m.type", "a.native_id"])
    .where("m.merged_into_media_id", "is", null)
    .where("a.is_external_id", "=", true)
    .where("a.status", "=", "confirmed")
    .where("a.needs_review", "=", false)
    .where((eb) =>
      eb.or([
        eb.and([eb("m.id", "=", c.mediaId), eb("a.namespace", "=", c.imdb ? "imdb" : "tmdb")]),
        eb.and([
          eb("m.id", "=", c.other),
          eb("a.namespace", "=", c.namespace),
          eb("a.native_id", "=", c.nativeId),
        ]),
      ]),
    )
    .orderBy("m.id");
  const rows = await (db.isTransaction ? query.forUpdate() : query).execute();
  const anchor = rows.find((r) => r.id === c.mediaId);
  return rows.some((r) => r.id === c.other) && anchor && (!c.imdb || anchor.native_id === c.imdb)
    ? anchor
    : null;
}

function sameAlert(row: AlertRow) {
  return sql<boolean>`id = ${row.id} and status = 'open' and alert_type = ${REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT}
    and media_id is not distinct from ${row.media_id}::uuid and details = ${JSON.stringify(row.details)}::jsonb`;
}

async function recheckConflict(
  db: Db,
  c: Conflict,
  input: VerifyAndAutoMergeDuplicateInput,
  gateway: TmdbGateway | undefined,
) {
  const anchor = await loadConflictAnchor(db, c);
  if (!anchor) return blocked("stale_merge_evidence");
  if (!gateway) return blocked("tmdb_gateway_unavailable");

  let fetched;
  let tmdbId: string;
  // A saved 年番 range (#241): the air year of its first episode on TMDB, as exploration checked it.
  let rangeFirstAirYear: number | null = null;
  try {
    const holderImdb = c.anchor === "holder" && c.namespace === "imdb" ? c.nativeId : null;
    let tmdb = holderImdb ? null : parseTmdbNativeId(anchor.native_id);
    const findImdb = c.imdb ?? holderImdb;
    if (findImdb) {
      const hits = (await gateway.findByImdbId(findImdb)).filter((hit) => hit.type === anchor.type);
      tmdb = hits.length === 1 ? hits[0]! : null;
    }
    if (!tmdb || tmdb.type !== anchor.type) return blocked("stale_merge_evidence");
    tmdbId = tmdb.id;
    const key = `${tmdb.type}:${tmdb.id}`;
    if (c.namespace === "tmdb" && key !== c.nativeId) return blocked("stale_merge_evidence");
    fetched = await gateway.fetchMediaSnapshotAndExternalIds(tmdb.type, tmdb.id);
    if (!fetched || fetched.type !== anchor.type || fetched.externalIds.tmdb !== key) {
      return blocked("stale_merge_evidence");
    }
    // Secondary ID lookups can be unavailable even when the TMDB detail request succeeded.
    if (!fetched.externalIds[c.namespace] || (c.imdb && !fetched.externalIds.imdb)) {
      return blocked("incomplete_catalog_evidence");
    }
    if (
      fetched.externalIds[c.namespace] !== c.nativeId ||
      (c.imdb && fetched.externalIds.imdb !== c.imdb)
    ) {
      return blocked("stale_merge_evidence");
    }
    const range = c.catalogEntryPlacement;
    if (range) {
      const episodes = await gateway.fetchSeasonEpisodes(tmdb.id, range.season);
      const airDate = episodes?.find((e) => e.episode === range.firstEpisode)?.airDate ?? null;
      if (!airDate) return blocked("incomplete_catalog_evidence");
      rangeFirstAirYear = Number(airDate.slice(0, 4));
    }
  } catch {
    return blocked("tmdb_lookup_failed");
  }

  const evidence = buildCatalogTargetSnapshotFromTmdb(fetched);
  /**
   * Whether the catalog entry corroborates `snap`. The entry holding a saved 年番 range is checked
   * as exploration checked it: its year against its first episode's air year, not the whole
   * series' start (年番3 of 2026 on a show from 2024), then type, IDs and titles (#241).
   */
  const corroborates = (snap: MergeCandidateMediaSnapshot, ownTitles: readonly string[]) => {
    const range = c.catalogEntryPlacement;
    if (!range || snap.id !== range.mediaId) {
      return doesCatalogTargetMatchMediaSnapshot(snap, ownTitles, evidence);
    }
    const own = snap.seasons.filter((s) => s.season > 0);
    const entryYear = own.length === 1 ? own[0]!.airYear : null;
    return (
      entryYear != null &&
      entryYear === rangeFirstAirYear &&
      doesCatalogTargetMatchMediaSnapshot({ ...snap, year: null, seasons: [] }, ownTitles, evidence)
    );
  };
  const mergeInput: VerifyAndAutoMergeDuplicateInput = {
    ...input,
    catalogEntryPlacement: c.catalogEntryPlacement,
    // The series the anchor's TMDB ID names: the target places the entry on its seasons when it
    // holds that ID, though its own seasons don't list them yet (#262).
    targetTmdbSeasons: { nativeId: fetched.externalIds.tmdb, seasons: fetched.snapshot.seasons },
    // A title-matched claimant gets the entry's titles, as in exploration; the holder needs its own.
    extraTitlesByMediaId: new Map([
      [
        c.namespace === "tmdb" && c.anchor !== "holder" ? c.other : c.mediaId,
        [evidence.snapshot.title, evidence.snapshot.originalTitle],
      ],
    ]),
  };
  const guard: MergeGuard = async (trx, source, target, placedSeason) => {
    const current = await loadConflictAnchor(trx, c);
    if (
      current?.native_id !== anchor.native_id ||
      current.type !== anchor.type ||
      !(await trx
        .selectFrom("review_alerts")
        .select("id")
        .where(sameAlert(c.row))
        .forUpdate()
        .executeTakeFirst())
    ) {
      return "stale_merge_evidence";
    }
    if (
      (c.anchor === "claimant_tmdb" && target.id !== c.mediaId) ||
      // The entry's own title without the season number it was placed by: 「花样男子2」 (#262).
      !corroborates(
        source,
        titlesWithoutPlacedSeasonNumber([source.title, source.originalTitle], placedSeason),
      ) ||
      !corroborates(target, [])
    ) {
      return "conflicting_catalog_evidence";
    }
    return null;
  };
  const outcome = await attemptAutoMerge(db, mergeInput, guard);

  // A later season whose only gap is longer than it waits on TMDB's air dates for that season
  // (#318): fetch them, as for a saved range, and check again.
  const gapSeason =
    !outcome.merged && outcome.blockReason === "episode_gap_unverified"
      ? (outcome.details as Record<string, unknown>).season
      : null;
  if (typeof gapSeason !== "number") return outcome;
  let episodes;
  try {
    episodes = await gateway.fetchSeasonEpisodes(tmdbId, gapSeason);
  } catch {
    return blocked("tmdb_lookup_failed");
  }
  if (!episodes) return blocked("incomplete_catalog_evidence");
  return attemptAutoMerge(
    db,
    {
      ...mergeInput,
      targetSeasonEpisodes: { nativeId: fetched.externalIds.tmdb, season: gapSeason, episodes },
    },
    guard,
  );
}

export const DUPLICATE_CONVERGENCE_SYNC_KEY = "duplicate_convergence";

interface CatalogConvergenceCursor {
  namespace: "douban" | "bangumi";
  nativeId: string;
  lastMediaIdA: string | null;
  lastMediaIdB: string | null;
}

function parseCatalogConvergenceCursor(metadata: unknown): CatalogConvergenceCursor | null {
  const obj = parseJsonObject(metadata);
  const raw = obj.catalogCursor;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (
    (rec.namespace === "douban" || rec.namespace === "bangumi") &&
    typeof rec.nativeId === "string" &&
    rec.nativeId.length > 0
  ) {
    const lastMediaIdA =
      typeof rec.lastMediaIdA === "string" && rec.lastMediaIdA.length > 0 ? rec.lastMediaIdA : null;
    const lastMediaIdB =
      lastMediaIdA !== null && typeof rec.lastMediaIdB === "string" && rec.lastMediaIdB.length > 0
        ? rec.lastMediaIdB
        : null;
    return { namespace: rec.namespace, nativeId: rec.nativeId, lastMediaIdA, lastMediaIdB };
  }
  return null;
}

async function fetchDuplicateCatalogGroups(
  db: Db,
  limit: number,
  afterCursor: CatalogConvergenceCursor | null,
): Promise<Array<{ namespace: AssociationNamespaceRow; native_id: string }>> {
  if (limit <= 0) {
    return [];
  }
  let query = db
    .selectFrom("associations as a")
    .innerJoin("media as m", "m.id", "a.media_id")
    .where("a.is_external_id", "=", false)
    .where("a.namespace", "in", ["douban", "bangumi"])
    .where("a.status", "in", ["confirmed", "seed_unconfirmed"])
    .where("a.needs_review", "=", false)
    .where("m.merged_into_media_id", "is", null);

  if (afterCursor) {
    const inclusiveCurrentGroup = afterCursor.lastMediaIdA !== null;
    query = query.where((eb) =>
      eb.or([
        eb("a.namespace", ">", afterCursor.namespace),
        eb.and([
          eb("a.namespace", "=", afterCursor.namespace),
          eb("a.native_id", inclusiveCurrentGroup ? ">=" : ">", afterCursor.nativeId),
        ]),
      ]),
    );
  }

  return query
    .select(["a.namespace", "a.native_id"])
    .groupBy(["a.namespace", "a.native_id"])
    .having(sql<number>`count(distinct a.media_id)`, ">", 1)
    .orderBy("a.namespace", "asc")
    .orderBy("a.native_id", "asc")
    .limit(limit)
    .execute();
}

/**
 * Idempotent background sweep converging existing unmerged canonical duplicates sharing
 * active `douban`/`bangumi` entries or open `agent_external_id_conflict` alerts.
 * Advances a keyset cursor in `sync_state` past blocked catalog groups and reserves
 * capacity for due conflict alerts so blocked pairs cannot starve later groups or alerts.
 */
export async function convergeDuplicateMedia(
  db: Db,
  options: ConvergeDuplicateMediaOptions = {},
): Promise<ConvergeDuplicateMediaResult> {
  const batchSize = Math.min(Math.max(Math.floor(options.batchSize ?? 25), 1), 100);
  const now = options.now ?? new Date();
  const actorUserId = options.actorUserId ?? null;

  const candidatePairs: Array<{
    mediaIdA: string;
    mediaIdB: string;
    reason: string;
    conflict?: Conflict;
    sharedCatalog?: VerifyAndAutoMergeWithCatalogInput["sharedCatalog"];
  }> = [];
  const finishAlert = (db: Db, row: AlertRow, reason: string, resolved: boolean) =>
    db
      .updateTable("review_alerts")
      .where(sameAlert(row))
      .set({
        // The writer's reason says why the merge first failed: keep it, and the latest beside it.
        details: JSON.stringify({
          ...row.details,
          autoMergeBlockedReason:
            typeof row.details.autoMergeBlockedReason === "string"
              ? row.details.autoMergeBlockedReason
              : reason,
          lastAutoMergeBlockedReason: reason,
        }),
        ...(resolved
          ? { status: "resolved" as const, resolved_at: now, resolved_by_user_id: actorUserId }
          : {}),
      })
      .execute();

  const collectOpenAlerts = async (limit: number) => {
    if (limit <= 0) return;
    // Claim before doing I/O: overlapping crons skip in-flight work; a crashed claim expires by itself.
    await db.transaction().execute(async (trx) => {
      const checked = sql<Date | null>`case when details ->> 'autoMergeCheckedAt' ~ '^[0-9]{4}-'
        and pg_input_is_valid(details ->> 'autoMergeCheckedAt', 'timestamptz')
        then (details ->> 'autoMergeCheckedAt')::timestamptz end`;
      // Writers stamp their first attempt without a count. Unchecked historical rows are due immediately.
      const due = sql<Date>`${checked} + case coalesce(details ->> 'autoMergeAttempts', '1')
        when '1' then interval '1 hour' when '2' then interval '6 hours' else interval '24 hours' end`;
      const alerts = await trx
        .selectFrom("review_alerts")
        .select(["id", "media_id", "details"])
        .where("alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
        .where("status", "=", "open")
        .where((eb) =>
          eb.or([
            eb(checked, "is", null),
            eb(due, "<=", now),
            eb(checked, ">", new Date(now.getTime() + 86_400_000)),
          ]),
        )
        .orderBy(checked, (ob) => ob.asc().nullsFirst())
        .orderBy("created_at")
        .orderBy("id")
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute();
      for (const row of alerts) {
        const prev = parseJsonObject(row.details);
        const count =
          typeof prev.autoMergeAttempts === "number" &&
          Number.isSafeInteger(prev.autoMergeAttempts) &&
          prev.autoMergeAttempts > 0
            ? prev.autoMergeAttempts
            : prev.autoMergeCheckedAt
              ? 1
              : 0;
        row.details = {
          ...prev,
          autoMergeCheckedAt: now.toISOString(),
          autoMergeAttempts: count + 1,
        };
        await trx
          .updateTable("review_alerts")
          .where("id", "=", row.id)
          .set({ details: JSON.stringify(row.details) })
          .execute();
        const conflict = parseConflict(row);
        if (!conflict) {
          await finishAlert(trx, row, "invalid_alert_target", true);
          continue;
        }
        candidatePairs.push({
          mediaIdA: conflict.mediaId,
          mediaIdB: conflict.other,
          reason: "converge_external_id_conflict_alert",
          conflict,
        });
      }
    });
  };

  // Unchecked alerts come first; eligible retries rotate oldest-check first within this quota.
  const reservedAlertQuota = batchSize === 1 ? 1 : Math.max(1, Math.floor(batchSize / 4));
  await collectOpenAlerts(reservedAlertQuota);

  // Collect pairs sharing an active exclusive catalog (`douban`/`bangumi`) association starting
  // after the persisted keyset cursor, bounded by the remaining pair budget.
  const catalogPairBudget = Math.max(0, batchSize - candidatePairs.length);
  if (catalogPairBudget > 0) {
    const stateRow = await db
      .selectFrom("sync_state")
      .select(["metadata", "updated_at"])
      .where("sync_key", "=", DUPLICATE_CONVERGENCE_SYNC_KEY)
      .executeTakeFirst();
    const initialCursor = stateRow ? parseCatalogConvergenceCursor(stateRow.metadata) : null;

    // Space outbound catalog batches apart, with a longer cooldown before replaying a finished pass.
    const cooling = Boolean(
      options.outbound &&
      stateRow &&
      now.getTime() < new Date(stateRow.updated_at).getTime() + (initialCursor ? 5 : 60) * 60_000,
    );
    let duplicateCatalogGroups = cooling
      ? []
      : await fetchDuplicateCatalogGroups(db, catalogPairBudget, initialCursor);
    if (!options.outbound && initialCursor !== null && duplicateCatalogGroups.length === 0) {
      duplicateCatalogGroups = await fetchDuplicateCatalogGroups(db, catalogPairBudget, null);
    }

    let nextCursor: CatalogConvergenceCursor | null = null;
    let reachedPairLimit = false;

    const addGroupPair = (
      group: { namespace: AssociationNamespaceRow; native_id: string },
      a: string,
      b: string,
    ): boolean => {
      // Different keys for the same pair are independent evidence and each uses one batch slot.
      candidatePairs.push({
        mediaIdA: a,
        mediaIdB: b,
        reason: `converge_shared_catalog:${group.namespace}:${group.native_id}`,
        sharedCatalog: { namespace: group.namespace, nativeId: group.native_id },
      });
      if (candidatePairs.length >= batchSize) {
        nextCursor = {
          namespace: group.namespace as "douban" | "bangumi",
          nativeId: group.native_id,
          lastMediaIdA: a,
          lastMediaIdB: b,
        };
        reachedPairLimit = true;
        return true;
      }
      return false;
    };

    const baseGroupMembersQuery = (group: {
      namespace: AssociationNamespaceRow;
      native_id: string;
    }) =>
      db
        .selectFrom("associations as a")
        .innerJoin("media as m", "m.id", "a.media_id")
        .where("a.is_external_id", "=", false)
        .where("a.namespace", "=", group.namespace)
        .where("a.native_id", "=", group.native_id)
        .where("a.status", "in", ["confirmed", "seed_unconfirmed"])
        .where("a.needs_review", "=", false)
        .where("m.merged_into_media_id", "is", null)
        .select("m.id as media_id")
        .distinct();

    const collectPairsForAnchor = async (
      group: { namespace: AssociationNamespaceRow; native_id: string },
      anchorId: string,
      initialAfterId: string,
    ): Promise<boolean> => {
      let afterId = initialAfterId;
      while (candidatePairs.length < batchSize) {
        const limit = batchSize - candidatePairs.length;
        const partners = await baseGroupMembersQuery(group)
          .where("m.id", ">", afterId)
          .orderBy("m.id", "asc")
          .limit(limit)
          .execute();
        for (const partner of partners) {
          afterId = partner.media_id;
          if (addGroupPair(group, anchorId, partner.media_id)) {
            return true;
          }
        }
        if (partners.length < limit) {
          break;
        }
      }
      return false;
    };

    for (const group of duplicateCatalogGroups) {
      if (candidatePairs.length >= batchSize) {
        reachedPairLimit = true;
        break;
      }

      const isResumingGroup =
        initialCursor !== null &&
        group.namespace === initialCursor.namespace &&
        group.native_id === initialCursor.nativeId &&
        initialCursor.lastMediaIdA !== null;

      const resumeA = isResumingGroup ? initialCursor!.lastMediaIdA : null;
      const resumeB = isResumingGroup ? initialCursor!.lastMediaIdB : null;

      if (resumeA !== null && resumeB !== null) {
        const anchorActive = await baseGroupMembersQuery(group)
          .where("m.id", "=", resumeA)
          .executeTakeFirst();

        if (anchorActive && (await collectPairsForAnchor(group, resumeA, resumeB))) {
          break;
        }
      }

      let afterAnchorId = resumeA;
      while (candidatePairs.length < batchSize) {
        const fetchLimit = batchSize - candidatePairs.length + 1;
        let anchorQuery = baseGroupMembersQuery(group);
        if (afterAnchorId !== null) {
          anchorQuery = anchorQuery.where("m.id", ">", afterAnchorId);
        }
        const anchors = await anchorQuery.orderBy("m.id", "asc").limit(fetchLimit).execute();

        if (anchors.length < 2) {
          break;
        }

        for (let i = 0; i < anchors.length - 1; i += 1) {
          const anchorId = anchors[i]!.media_id;
          afterAnchorId = anchorId;
          if (await collectPairsForAnchor(group, anchorId, anchorId)) {
            break;
          }
        }
        if (reachedPairLimit || anchors.length < fetchLimit) {
          break;
        }
      }
      if (reachedPairLimit) {
        break;
      }
    }

    if (
      !reachedPairLimit &&
      duplicateCatalogGroups.length === catalogPairBudget &&
      duplicateCatalogGroups.length > 0
    ) {
      const lastGroup = duplicateCatalogGroups[duplicateCatalogGroups.length - 1]!;
      nextCursor = {
        namespace: lastGroup.namespace as "douban" | "bangumi",
        nativeId: lastGroup.native_id,
        lastMediaIdA: null,
        lastMediaIdB: null,
      };
    }

    if (
      !cooling &&
      (initialCursor !== null ||
        nextCursor !== null ||
        (options.outbound && duplicateCatalogGroups.length > 0))
    ) {
      const syncDate = now.toISOString().slice(0, 10);
      const serializedMeta = JSON.stringify({
        catalogCursor: nextCursor,
        updatedAt: now.toISOString(),
      });
      await db
        .insertInto("sync_state")
        .values({
          sync_key: DUPLICATE_CONVERGENCE_SYNC_KEY,
          last_synced_date: syncDate,
          metadata: serializedMeta,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.column("sync_key").doUpdateSet({
            last_synced_date: syncDate,
            metadata: serializedMeta,
            updated_at: now,
          }),
        )
        .execute();
    }
  }

  // Fill any remaining capacity with due conflict alerts.
  if (candidatePairs.length < batchSize) {
    await collectOpenAlerts(batchSize - candidatePairs.length);
  }

  const mergedPairs: ConvergeDuplicateMediaResult["mergedPairs"] = [];
  let skippedCount = 0;

  const gateway =
    options.tmdbGateway ??
    options.catalogConfig?.tmdbGateway ??
    (options.outbound &&
      createTmdbGateway(options.outbound, options.tmdbConfig ?? options.catalogConfig?.tmdb));
  for (const candidate of candidatePairs) {
    const input = { ...candidate, actorUserId, now };
    const outcome = candidate.conflict
      ? await recheckConflict(db, candidate.conflict, input, gateway)
      : await verifyAndAutoMergeDuplicateMedia(db, { ...options, ...input });

    if (outcome.merged) {
      mergedPairs.push({
        sourceMediaId: outcome.sourceMediaId,
        targetMediaId: outcome.targetMediaId,
        reason: candidate.reason,
      });
    } else {
      skippedCount += 1;
      if (candidate.conflict) {
        await finishAlert(
          db,
          candidate.conflict.row,
          outcome.blockReason,
          [
            "stale_merge_evidence",
            "already_same_media",
            "media_not_found",
            "media_already_merged",
          ].includes(outcome.blockReason),
        );
      }
    }
  }

  return {
    inspectedPairs: candidatePairs.length,
    mergedCount: mergedPairs.length,
    skippedCount,
    mergedPairs,
  };
}
