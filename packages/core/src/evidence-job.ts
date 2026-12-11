import { formatExternalKey, type CatalogNamespace } from "@media-ref/client";
import type { Database, Db, ExternalIdNamespaceRow, JsonObject } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import {
  createDefaultAdapterRegistry,
  isTier2Adapter,
  type AdapterRegistry,
} from "./adapters/index.ts";
import { hasSplitInstallments } from "./adapters/variety.ts";
import {
  CATALOG_EVIDENCE_PRIORITY,
  parseCatalogTargetKey,
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
  type CatalogTargetSnapshot,
} from "./catalog-gateway.ts";
import {
  CONFLICT_REASONS,
  evaluateEvidenceCheckConflict,
  findConflictingAssociations,
  recordLockedAssociationAlertInTx,
} from "./conflict-resolution.ts";
import {
  evaluateEvidenceGate,
  type CatalogEvidence,
  type EvidenceGateStep2Evaluator,
} from "./evidence-gate.ts";
import { reopenDemandAfterRejectionInTx } from "./demands.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import {
  fetchSegmentEpisodeEvidence,
  withSegmentSeasonEpisodes,
  withUnairedSeasons,
} from "./season-coverage.ts";
import {
  enqueueJob,
  inJobPhase,
  isLockContentionErrorMessage,
  type JobExecutionOutcome,
  type JobHandler,
} from "./jobs.ts";
import {
  approveChangeRequestInTransaction,
  changeRequestUnchangedInTx,
  EVIDENCE_CHECK_JOB_TYPE,
  fetchApprovalTargetTmdbSeasons,
  getChangeRequestById,
  isUuid,
  MediaServiceError,
  TIER1_MANUAL_REVIEW_REASON,
} from "./media-service.ts";
import { enqueueReviewAgentJobInTx, REVIEW_AGENT_USER_ID } from "./review-agent.ts";
import { createTmdbGateway, type TmdbGateway, type TmdbGatewayConfig } from "./tmdb.ts";

export interface EvidenceCheckJobOptions {
  adapterRegistry?: AdapterRegistry;
  catalogConfig?: CatalogGatewayConfig;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  evaluateStep2?: EvidenceGateStep2Evaluator;
  /** Longest the decision waits for a lock; defaults to `EVIDENCE_DECISION_LOCK_TIMEOUT_MS`. */
  decisionLockTimeoutMs?: number;
}

// Association keys a concurrent approval can write first, e.g. the external-ID backfill (#182).
// Revision-number conflicts are not here: they still fail the attempt and retry.
const ASSOCIATION_KEY_CONSTRAINTS = new Set([
  "associations_media_namespace_native_uidx",
  "associations_external_id_namespace_native_uidx",
  "associations_external_id_media_namespace_uidx",
]);

function isAssociationKeyRace(error: unknown): error is Error & { constraint: string } {
  if (!(error instanceof Error)) return false;
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return (
    code === "23505" &&
    typeof constraint === "string" &&
    ASSOCIATION_KEY_CONSTRAINTS.has(constraint)
  );
}

interface MarkNeedsReviewInput {
  changeRequestId: string;
  evidence: JsonObject | null;
  conflictReason: string;
  decisionReason: string;
  now: Date;
}

function mergeEvidenceWithExistingMetadata(
  existingEvidence: JsonObject | null,
  nextEvidence: JsonObject,
  replacesAssociationId: string | null,
): JsonObject {
  return {
    ...existingEvidence,
    ...nextEvidence,
    ...(replacesAssociationId !== null ? { replacesAssociationId } : {}),
  };
}

/**
 * Marks the request `needs_review` and queues its review in the same transaction: every request
 * that turns `needs_review` is decided by the review agent, never left waiting (CONSTITUTION.md).
 * Returns whether the request was still `pending_evidence` and is now `needs_review`.
 */
async function markChangeRequestNeedsReviewInTx(
  trx: Transaction<Database>,
  input: MarkNeedsReviewInput,
): Promise<boolean> {
  const result = await trx
    .updateTable("change_requests")
    .set({
      status: "needs_review",
      evidence: input.evidence !== null ? JSON.stringify(input.evidence) : null,
      conflict_reason: input.conflictReason,
      decision_reason: input.decisionReason,
      updated_at: input.now,
    })
    .where("id", "=", input.changeRequestId)
    .where("status", "=", "pending_evidence")
    .executeTakeFirst();
  const marked = result.numUpdatedRows > 0n;
  if (marked) {
    await enqueueReviewAgentJobInTx(trx, {
      changeRequestId: input.changeRequestId,
      now: input.now,
    });
  }
  return marked;
}

/**
 * Closes a request the same, already effective collection covers: nothing to apply and nothing
 * wrong with it, so it is neither approved nor rejected. Its demand settles as after a decision
 * (fulfilled when covered). A request no longer `pending_evidence` is left as it is. A comment
 * written while evidence was collected waits for a review, which a closed request never gets:
 * such a request goes to the review agent as before instead.
 */
async function closeChangeRequestInTx(
  trx: Transaction<Database>,
  input: { changeRequestId: string; evidence: JsonObject; decisionReason: string; now: Date },
): Promise<void> {
  const commented = await trx
    .selectFrom("change_request_comments")
    .select("id")
    .where("change_request_id", "=", input.changeRequestId)
    .where("author_user_id", "<>", REVIEW_AGENT_USER_ID)
    .executeTakeFirst();
  if (commented) {
    await markChangeRequestNeedsReviewInTx(trx, {
      changeRequestId: input.changeRequestId,
      evidence: input.evidence,
      conflictReason: CONFLICT_REASONS.BOTH_PASSED_EVIDENCE_GATE,
      decisionReason: "Covered by the collection in effect; commented while evidence was collected",
      now: input.now,
    });
    return;
  }
  const closed = await trx
    .updateTable("change_requests")
    .set({
      status: "closed",
      evidence: JSON.stringify(input.evidence),
      conflict_reason: null,
      decision_reason: input.decisionReason,
      reviewed_at: input.now,
      updated_at: input.now,
    })
    .where("id", "=", input.changeRequestId)
    .where("status", "=", "pending_evidence")
    .returning("demand_id")
    .executeTakeFirst();
  if (closed?.demand_id) {
    await reopenDemandAfterRejectionInTx(trx, { demandId: closed.demand_id, now: input.now });
  }
}

const MAX_PENDING_EVIDENCE_AGE_MS = 24 * 60 * 60_000;
// Longest a decision waits for a row or advisory lock before it fails and is rescheduled.
export const EVIDENCE_DECISION_LOCK_TIMEOUT_MS = 10_000;
// Allow the initial evidence_check job plus one cron replacement before routing to review. Jobs
// that failed only on lock contention (55P03, see EVIDENCE_DECISION_LOCK_TIMEOUT_MS) do not count:
// the evidence may well have passed and only the decision's write lost a lock wait, so routing the
// request to `evidence_unavailable` would be wrong (#242). The cron queues a fresh check instead,
// and MAX_PENDING_EVIDENCE_AGE_MS still ends a request whose decision never gets its locks.
const MAX_FAILED_EVIDENCE_JOBS = 2;

/**
 * When the request's current evidence check was asked for: its creation, or a later requeue (a
 * media merge moving its segments, `evidence.evidenceRequeuedAt`). The deadline counts from it.
 */
const evidenceRequestedAt = sql<Date>`coalesce((change_requests.evidence->>'evidenceRequeuedAt')::timestamptz, change_requests.created_at)`;

export async function enqueuePendingEvidenceChecks(db: Db, { now }: { now: Date }): Promise<void> {
  const cutoff = new Date(now.getTime() - MAX_PENDING_EVIDENCE_AGE_MS);
  await db.transaction().execute(async (trx) => {
    const requests = await trx
      .selectFrom("change_requests")
      .select(["id", "evidence", evidenceRequestedAt.as("requested_at")])
      .where("status", "=", "pending_evidence")
      .where((eb) =>
        eb.or([
          eb(evidenceRequestedAt, "<", cutoff),
          eb.not(
            eb.exists(
              eb
                .selectFrom("background_jobs")
                .select("id")
                .where("status", "in", ["pending", "leased"])
                .where(
                  "dedupe_key",
                  "=",
                  sql<string>`${EVIDENCE_CHECK_JOB_TYPE} || ':' || change_requests.id::text`,
                ),
            ),
          ),
        ]),
      )
      .orderBy("created_at")
      .limit(50)
      .forUpdate()
      .skipLocked()
      .execute();
    for (const request of requests) {
      if (new Date(request.requested_at) < cutoff) {
        await markChangeRequestNeedsReviewInTx(trx, {
          changeRequestId: request.id,
          evidence: { ...request.evidence, evidenceTimedOutAt: now.toISOString() },
          conflictReason: "catalog_not_found",
          decisionReason: "Evidence could not be verified before the deadline",
          now,
        });
        continue;
      }

      const dedupeKey = `${EVIDENCE_CHECK_JOB_TYPE}:${request.id}`;
      const failedJobs = await trx
        .selectFrom("background_jobs")
        .select("error_message")
        .where("job_type", "=", EVIDENCE_CHECK_JOB_TYPE)
        .where("dedupe_key", "=", dedupeKey)
        .where("status", "=", "failed")
        .orderBy("updated_at", "desc")
        .execute()
        .then((jobs) => jobs.filter((j) => !isLockContentionErrorMessage(j.error_message)));

      if (failedJobs.length >= MAX_FAILED_EVIDENCE_JOBS) {
        const lastError = failedJobs.find((j) => j.error_message)?.error_message ?? null;
        await markChangeRequestNeedsReviewInTx(trx, {
          changeRequestId: request.id,
          evidence: {
            ...request.evidence,
            evidenceExhaustedAt: now.toISOString(),
            failedEvidenceJobCount: failedJobs.length,
            ...(lastError ? { lastEvidenceError: lastError } : {}),
          },
          conflictReason: "evidence_unavailable",
          decisionReason: lastError
            ? `Evidence check failed repeatedly: ${lastError}`
            : "Evidence check failed repeatedly after maximum retries",
          now,
        });
      } else {
        await enqueueJob(trx, {
          jobType: EVIDENCE_CHECK_JOB_TYPE,
          payload: { changeRequestId: request.id },
          dedupeKey,
          runAfter: now,
        });
      }
    }
  });
}

async function resolveAuthoritativeCatalogKey(
  db: Db,
  mediaId: string | null,
  targetExternalKey: string,
): Promise<string | null> {
  if (mediaId) {
    const [extRows, catalogAssocRows] = await Promise.all([
      db
        .selectFrom("associations")
        .where("is_external_id", "=", true)
        .select(["namespace", "native_id"])
        .where("media_id", "=", mediaId)
        .$narrowType<{ namespace: ExternalIdNamespaceRow }>()
        .execute(),
      db
        .selectFrom("associations")
        .where("is_external_id", "=", false)
        .select(["namespace", "native_id"])
        .where("media_id", "=", mediaId)
        .where("namespace", "in", ["bangumi", "douban"])
        .where("status", "=", "confirmed")
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
    ]);

    const keyByNamespace = new Map<CatalogNamespace, string>();
    for (const row of extRows) {
      if (!keyByNamespace.has(row.namespace)) {
        keyByNamespace.set(
          row.namespace,
          formatExternalKey({ namespace: row.namespace, nativeId: row.native_id }),
        );
      }
    }
    for (const row of catalogAssocRows) {
      const ns = row.namespace as CatalogNamespace;
      if (!keyByNamespace.has(ns)) {
        keyByNamespace.set(ns, formatExternalKey({ namespace: ns, nativeId: row.native_id }));
      }
    }

    for (const preferredNamespace of CATALOG_EVIDENCE_PRIORITY) {
      const candidate = keyByNamespace.get(preferredNamespace);
      if (candidate) {
        return candidate;
      }
    }
  }

  const parsedTarget = parseCatalogTargetKey(targetExternalKey);
  return parsedTarget ? parsedTarget.canonicalKey : null;
}

/**
 * Decides a request only if it still has the media and segments the check read. A media merge
 * fences the checks of the requests it moves (#211, #213); this catches one it could not see, a
 * check that read the request just before the merge. The request stays `pending_evidence` without an
 * active check, and `enqueuePendingEvidenceChecks` queues a fresh one.
 */
export function createEvidenceCheckJobHandler(options: EvidenceCheckJobOptions = {}): JobHandler {
  const check = createUnguardedEvidenceCheck(options);
  const lockTimeoutMs = options.decisionLockTimeoutMs ?? EVIDENCE_DECISION_LOCK_TIMEOUT_MS;
  return async (ctx) => {
    const id = ctx.job.payload.changeRequestId;
    const read =
      typeof id === "string" && isUuid(id)
        ? await inJobPhase("read_change_request", () => getChangeRequestById(ctx.db, id))
        : null;
    const outcome = await check(ctx);
    if (outcome.status !== "completed" || !outcome.onCommit || !read) return outcome;
    const decide = outcome.onCommit;
    const mediaId = read.mediaId;
    return {
      ...outcome,
      async lockFirst(trx) {
        // A decision that waits this long on another writer's locks gives up and is retried; the
        // server's statement_timeout would otherwise cancel it at 30 s while it holds the job row,
        // the request row and a pooled connection (#224).
        await sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`.execute(trx);
        // An approval takes the media's merge lock. A merge of that media takes it and then this
        // job's row and the request's (`fenceMigratedEvidenceChecksInTx`): take it before them, in
        // the order at ADVISORY_LOCK_CLASSES (#254). A merge this waited on fenced the job off or
        // moved the request, and the commit discards the result.
        if (mediaId !== null) {
          await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, mediaId);
        }
      },
      async onCommit(trx, job) {
        const unchanged = await inJobPhase("lock_change_request", () =>
          changeRequestUnchangedInTx(trx, read),
        );
        if (unchanged) {
          await inJobPhase("decide", () => decide(trx, job));
          return;
        }
        await trx
          .updateTable("background_jobs")
          .set({ result: JSON.stringify({ ...outcome.result, discarded: "changed_during_check" }) })
          .where("id", "=", job.id)
          .execute();
      },
    };
  };
}

function createUnguardedEvidenceCheck(options: EvidenceCheckJobOptions): JobHandler {
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();

  return async (ctx): Promise<JobExecutionOutcome> => {
    const rawChangeRequestId = ctx.job.payload.changeRequestId;
    if (typeof rawChangeRequestId !== "string" || !isUuid(rawChangeRequestId)) {
      return {
        status: "failed",
        errorMessage: "evidence_check job payload requires a valid changeRequestId UUID",
      };
    }

    const changeRequest = await inJobPhase("read_change_request", () =>
      getChangeRequestById(ctx.db, rawChangeRequestId),
    );
    if (!changeRequest) {
      return {
        status: "completed",
        result: {
          changeRequestId: rawChangeRequestId,
          skipped: true,
          reason: "change_request_not_found",
        },
      };
    }

    if (changeRequest.status !== "pending_evidence") {
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          skipped: true,
          reason: `change_request_already_${changeRequest.status}`,
        },
      };
    }

    const checkedAt = ctx.now.toISOString();
    const replacesAssociationId =
      changeRequest.replacesAssociationId ??
      (typeof ctx.job.payload.replacesAssociationId === "string" &&
      isUuid(ctx.job.payload.replacesAssociationId)
        ? ctx.job.payload.replacesAssociationId
        : null);
    const mergeEvidence = (nextEvidence: JsonObject): JsonObject =>
      mergeEvidenceWithExistingMetadata(
        changeRequest.evidence,
        nextEvidence,
        replacesAssociationId,
      );

    const adapter = adapterRegistry.get(changeRequest.namespace);
    if (!adapter || !isTier2Adapter(adapter)) {
      const evidence = mergeEvidence({
        checkedAt,
        adapterTier: adapter?.tier ?? null,
        namespace: changeRequest.namespace,
      });
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "needs_review",
          conflictReason: TIER1_MANUAL_REVIEW_REASON,
        },
        async onCommit(trx) {
          await markChangeRequestNeedsReviewInTx(trx, {
            changeRequestId: changeRequest.id,
            evidence,
            conflictReason: TIER1_MANUAL_REVIEW_REASON,
            decisionReason: TIER1_MANUAL_REVIEW_REASON,
            now: ctx.now,
          });
        },
      };
    }

    // 1. Fetch fresh catalog evidence (TMDB, TVDB, IMDb, Bangumi, Douban, or Trakt) outside DB transaction locks
    const catalogKey = await inJobPhase("resolve_catalog_key", () =>
      resolveAuthoritativeCatalogKey(
        ctx.db,
        changeRequest.mediaId,
        changeRequest.targetExternalKey,
      ),
    );

    let catalogEvidence: CatalogEvidence | null = null;
    let prefetchedCatalog: CatalogTargetSnapshot | null = null;

    if (!catalogKey) {
      const evidence = mergeEvidence({
        checkedAt,
        catalogStatus: "unsupported_catalog",
        targetExternalKey: changeRequest.targetExternalKey,
      });
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "needs_review",
          conflictReason: "catalog_not_found",
        },
        async onCommit(trx) {
          await markChangeRequestNeedsReviewInTx(trx, {
            changeRequestId: changeRequest.id,
            evidence,
            conflictReason: "catalog_not_found",
            decisionReason: `No catalog evidence fetcher available for ${changeRequest.targetExternalKey}`,
            now: ctx.now,
          });
        },
      };
    }

    const catalogResult = await inJobPhase("fetch_catalog", () =>
      resolveCatalogTargetSnapshot(catalogKey, ctx.outbound, {
        ...options.catalogConfig,
        tmdb: options.catalogConfig?.tmdb ?? options.tmdbConfig,
        tmdbGateway: options.catalogConfig?.tmdbGateway ?? options.tmdbGateway,
      }),
    );

    if (catalogResult.status === "transient_error") {
      return {
        status: "retry",
        ...(catalogResult.retryAfterMs !== undefined
          ? { delayMs: catalogResult.retryAfterMs }
          : {}),
        errorMessage: catalogResult.reason,
      };
    }

    if (catalogResult.status === "not_found" || catalogResult.status === "invalid_key") {
      const evidence = mergeEvidence({
        checkedAt,
        catalogStatus: catalogResult.status,
        targetExternalKey: changeRequest.targetExternalKey,
        catalogKey,
      });
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "needs_review",
          conflictReason: "catalog_not_found",
        },
        async onCommit(trx) {
          await markChangeRequestNeedsReviewInTx(trx, {
            changeRequestId: changeRequest.id,
            evidence,
            conflictReason: "catalog_not_found",
            decisionReason:
              catalogResult.reason ??
              `Catalog media not found for ${changeRequest.targetExternalKey}`,
            now: ctx.now,
          });
        },
      };
    }

    prefetchedCatalog = catalogResult.target;
    // 2. Fetch fresh platform/collection evidence via Tier 2+ adapter outside DB locks
    const collectionResult = await inJobPhase("fetch_collection", () =>
      adapter.fetchCollection(changeRequest.nativeId, ctx.outbound),
    );

    if (collectionResult.status === "transient_error") {
      return {
        status: "retry",
        ...(collectionResult.retryAfterMs !== undefined
          ? { delayMs: collectionResult.retryAfterMs }
          : {}),
        errorMessage: collectionResult.reason,
      };
    }

    // 2b. Resolve variant description fallback when referenced only by variantId
    let resolvedVariantDescription = changeRequest.variantDescription;
    if (resolvedVariantDescription === null && changeRequest.variantId !== null) {
      const variantId = changeRequest.variantId;
      const variantRow = await inJobPhase("read_variant", () =>
        ctx.db
          .selectFrom("variants")
          .select("description")
          .where("id", "=", variantId)
          .executeTakeFirst(),
      );
      if (variantRow) {
        resolvedVariantDescription = variantRow.description;
      }
    }

    // 2c. Check whether this submission contradicts an existing confirmed or locked association
    const conflictingAssociations = await inJobPhase("find_conflicts", () =>
      findConflictingAssociations(ctx.db, {
        mediaId: changeRequest.mediaId,
        targetExternalKey: changeRequest.targetExternalKey,
        namespace: changeRequest.namespace,
        nativeId: changeRequest.nativeId,
        replacesAssociationId,
      }),
    );

    const tmdbGateway =
      options.catalogConfig?.tmdbGateway ??
      options.tmdbGateway ??
      createTmdbGateway(ctx.outbound, options.catalogConfig?.tmdb ?? options.tmdbConfig);
    // The TMDB series a catalog duplicate the approval merges is placed on (#411), fetched
    // before the commit's transaction.
    const approvalTmdbSeasons = () =>
      inJobPhase("fetch_tmdb_seasons", () =>
        fetchApprovalTargetTmdbSeasons(ctx.db, changeRequest, tmdbGateway),
      );
    catalogEvidence = await fetchSegmentEpisodeEvidence(
      tmdbGateway,
      catalogResult.target.evidence,
      collectionResult.status === "found"
        ? [changeRequest, ...conflictingAssociations]
        : conflictingAssociations,
      ctx.now,
    );
    // A movie mapped into a tv catalog may be one episode the platform files as a film: the gate
    // compares it with that episode's runtime (#270).
    if (
      collectionResult.status === "found" &&
      collectionResult.info.mediaType === "movie" &&
      catalogEvidence.mediaType === "tv" &&
      changeRequest.segments.length > 0
    ) {
      catalogEvidence = await withSegmentSeasonEpisodes(
        tmdbGateway,
        catalogEvidence,
        changeRequest.segments,
      );
    }
    // Parts of one installment (第1期(一)(二)) mapped linearly hold only where the catalog lists
    // the parts as episodes too: the gate compares them with the mapped episodes (#354).
    const linearSegments = changeRequest.segments.filter((s) => !s.nonLinear);
    if (
      collectionResult.status === "found" &&
      catalogEvidence.mediaType === "tv" &&
      linearSegments.length > 0 &&
      hasSplitInstallments(collectionResult.info.featureEpisodes)
    ) {
      catalogEvidence = await withSegmentSeasonEpisodes(
        tmdbGateway,
        catalogEvidence,
        linearSegments,
      );
    }
    // An empty collection fits only a season that has not premiered yet; existing associations
    // re-gated below may be such empty collections too.
    if (
      conflictingAssociations.length > 0 ||
      (collectionResult.status === "found" && collectionResult.info.featureEpisodeCount === 0)
    ) {
      catalogEvidence = await withUnairedSeasons(
        tmdbGateway,
        catalogEvidence,
        [changeRequest, ...conflictingAssociations].flatMap((m) => m.segments),
        ctx.now,
      );
    }

    if (conflictingAssociations.length > 0) {
      const conflictInput = {
        changeRequest,
        variantDescription: resolvedVariantDescription,
        replacesAssociationId,
        conflictingAssociations,
        catalogEvidence,
        newCollectionResult: collectionResult,
        adapterRegistry,
        outbound: ctx.outbound,
        evaluateStep2: options.evaluateStep2,
        checkedAt,
      };
      const conflictResolution = await inJobPhase("evaluate_conflict", () =>
        evaluateEvidenceCheckConflict(conflictInput),
      );

      if (conflictResolution.kind === "retry") {
        return {
          status: "retry",
          ...(conflictResolution.delayMs !== undefined
            ? { delayMs: conflictResolution.delayMs }
            : {}),
          errorMessage: conflictResolution.errorMessage,
        };
      }

      const mergedConflictEvidence = mergeEvidence(conflictResolution.evidenceRecord);

      if (conflictResolution.kind === "locked") {
        return {
          status: "completed",
          result: {
            changeRequestId: changeRequest.id,
            decision: "needs_review",
            conflictReason: conflictResolution.conflictReason,
          },
          async onCommit(trx) {
            await markChangeRequestNeedsReviewInTx(trx, {
              changeRequestId: changeRequest.id,
              evidence: mergedConflictEvidence,
              conflictReason: conflictResolution.conflictReason,
              decisionReason: conflictResolution.decisionReason,
              now: ctx.now,
            });
            for (const locked of conflictResolution.lockedAssociations) {
              await recordLockedAssociationAlertInTx(trx, {
                mediaId: locked.mediaId,
                associationId: locked.id,
                changeRequestId: changeRequest.id,
                namespace: changeRequest.namespace,
                nativeId: changeRequest.nativeId,
                existingNativeId: locked.nativeId,
                detectedAt: checkedAt,
              });
            }
          },
        };
      }

      if (conflictResolution.kind === "needs_review") {
        return {
          status: "completed",
          result: {
            changeRequestId: changeRequest.id,
            decision: "needs_review",
            conflictReason: conflictResolution.conflictReason,
          },
          async onCommit(trx) {
            await markChangeRequestNeedsReviewInTx(trx, {
              changeRequestId: changeRequest.id,
              evidence: mergedConflictEvidence,
              conflictReason: conflictResolution.conflictReason,
              decisionReason: conflictResolution.decisionReason,
              now: ctx.now,
            });
          },
        };
      }

      if (conflictResolution.kind === "close") {
        return {
          status: "completed",
          result: { changeRequestId: changeRequest.id, decision: "closed" },
          async onCommit(trx, job) {
            // Closing rests on the covering association as read: if it changed since (another
            // approval, a revoke, a season move), the request stays `pending_evidence` and
            // `enqueuePendingEvidenceChecks` queues a fresh check.
            await trx
              .selectFrom("associations")
              .select("id")
              .where(
                "id",
                "in",
                conflictingAssociations.map((a) => a.id),
              )
              .forUpdate()
              .execute();
            const current = await findConflictingAssociations(trx, {
              mediaId: changeRequest.mediaId,
              targetExternalKey: changeRequest.targetExternalKey,
              namespace: changeRequest.namespace,
              nativeId: changeRequest.nativeId,
              replacesAssociationId,
            });
            if (JSON.stringify(current) !== JSON.stringify(conflictingAssociations)) {
              await trx
                .updateTable("background_jobs")
                .set({
                  result: JSON.stringify({
                    changeRequestId: changeRequest.id,
                    decision: "closed",
                    discarded: "covering_association_changed",
                  }),
                })
                .where("id", "=", job.id)
                .execute();
              return;
            }
            await closeChangeRequestInTx(trx, {
              changeRequestId: changeRequest.id,
              evidence: mergedConflictEvidence,
              decisionReason: conflictResolution.decisionReason,
              now: ctx.now,
            });
          },
        };
      }

      // conflictResolution.kind === "auto_replace" (newPassed=true, oldPassed=false)
      const targetTmdbSeasons = await approvalTmdbSeasons();
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "approved",
          conflictReplaced: true,
        },
        async onCommit(trx) {
          await sql`savepoint sp_evidence_conflict_replace`.execute(trx);
          try {
            await inJobPhase("approve", () =>
              approveChangeRequestInTransaction(trx, {
                changeRequestId: changeRequest.id,
                reviewerUserId: null,
                reason: conflictResolution.decisionReason,
                evidence: mergedConflictEvidence,
                conflictReason: null,
                prefetchedCatalog,
                targetTmdbSeasons,
                allowedStatuses: ["pending_evidence"],
                replacesAssociationId,
                enforceUnlockedCheck: true,
                now: ctx.now,
              }),
            );
            await sql`release savepoint sp_evidence_conflict_replace`.execute(trx);
          } catch (error) {
            await sql`rollback to savepoint sp_evidence_conflict_replace`.execute(trx);
            if (
              error instanceof MediaServiceError &&
              error.code === "INVALID_CHANGE_REQUEST_STATE"
            ) {
              return;
            }
            if (error instanceof MediaServiceError && error.code === "ASSOCIATION_LOCKED") {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: mergedConflictEvidence,
                conflictReason: CONFLICT_REASONS.LOCKED_ASSOCIATION_CHALLENGED,
                decisionReason: error.message,
                now: ctx.now,
              });
              for (const conflict of conflictResolution.conflictingAssociations) {
                await recordLockedAssociationAlertInTx(trx, {
                  mediaId: conflict.mediaId,
                  associationId: conflict.id,
                  changeRequestId: changeRequest.id,
                  namespace: changeRequest.namespace,
                  nativeId: changeRequest.nativeId,
                  existingNativeId: conflict.nativeId,
                  detectedAt: checkedAt,
                });
              }
              return;
            }
            if (
              error instanceof MediaServiceError &&
              (error.code === "SEGMENT_OVERLAP" ||
                error.code === "INVALID_VARIANT" ||
                error.code === "INVALID_SEGMENTS" ||
                error.code === "SEGMENTS_NOT_ALLOWED_WITHOUT_BASELINE")
            ) {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: mergedConflictEvidence,
                conflictReason: error.code.toLowerCase(),
                decisionReason: error.message,
                now: ctx.now,
              });
              return;
            }
            if (isAssociationKeyRace(error)) {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: mergedConflictEvidence,
                conflictReason: "concurrent_association_write",
                decisionReason: `Concurrent write on ${error.constraint}: ${error.message}`,
                now: ctx.now,
              });
              return;
            }
            throw error;
          }
        },
      };
    }

    if (collectionResult.status === "not_found") {
      const evidence = mergeEvidence({
        checkedAt,
        catalog: {
          namespace: catalogEvidence.namespace,
          canonicalId: catalogEvidence.canonicalId,
          mediaType: catalogEvidence.mediaType,
          title: catalogEvidence.title,
          originalTitle: catalogEvidence.originalTitle ?? null,
          year: catalogEvidence.year,
          seasons: catalogEvidence.seasons,
          externalIds: catalogEvidence.externalIds,
        },
        collectionStatus: "not_found",
        collectionReason: collectionResult.reason ?? null,
      });
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "needs_review",
          conflictReason: "collection_not_found",
        },
        async onCommit(trx) {
          await markChangeRequestNeedsReviewInTx(trx, {
            changeRequestId: changeRequest.id,
            evidence,
            conflictReason: "collection_not_found",
            decisionReason:
              collectionResult.reason ??
              `Collection ${changeRequest.namespace}:${changeRequest.nativeId} not found`,
            now: ctx.now,
          });
        },
      };
    }

    // 3. Evaluate deterministic Evidence Gate (Step 1 + Step 2)
    const gate = evaluateEvidenceGate({
      catalog: catalogEvidence,
      collection: collectionResult.info,
      segments: changeRequest.segments,
      setDefaultVariant: changeRequest.setDefaultVariant,
      variantDescription: resolvedVariantDescription,
      evaluateStep2: options.evaluateStep2,
    });

    const evidenceRecord = mergeEvidence({
      checkedAt,
      catalog: {
        namespace: catalogEvidence.namespace,
        canonicalId: catalogEvidence.canonicalId,
        mediaType: catalogEvidence.mediaType,
        title: catalogEvidence.title,
        originalTitle: catalogEvidence.originalTitle ?? null,
        year: catalogEvidence.year,
        seasons: catalogEvidence.seasons,
        externalIds: catalogEvidence.externalIds,
        // The film's runtime decides the genre and series channel exceptions: the review agent
        // reruns Step 1 on this record (#304).
        ...(typeof catalogEvidence.runtimeMinutes === "number" && catalogEvidence.runtimeMinutes > 0
          ? { runtimeMinutes: catalogEvidence.runtimeMinutes }
          : {}),
        ...(catalogEvidence.unairedSeasons
          ? { unairedSeasons: [...catalogEvidence.unairedSeasons] }
          : {}),
      },
      collection: {
        namespace: collectionResult.info.namespace,
        canonicalId: collectionResult.info.canonicalId,
        title: collectionResult.info.title,
        originalTitle: collectionResult.info.originalTitle ?? null,
        aliases: collectionResult.info.aliases ?? [],
        year: collectionResult.info.year,
        mediaType: collectionResult.info.mediaType,
        featureEpisodeCount: collectionResult.info.featureEpisodeCount,
        externalIds: collectionResult.info.externalIds ?? {},
        ...(collectionResult.info.listedPlatforms
          ? { listedPlatforms: [...collectionResult.info.listedPlatforms] }
          : {}),
        ...(collectionResult.info.previewOnly ? { previewOnly: true } : {}),
      },
      gate: {
        decision: gate.decision,
        step1: gate.step1,
        step2: gate.step2,
        conflicts: gate.conflicts,
        reasons: gate.reasons,
      },
    });

    if (gate.decision === "pass") {
      const targetTmdbSeasons = await approvalTmdbSeasons();
      return {
        status: "completed",
        result: {
          changeRequestId: changeRequest.id,
          decision: "approved",
          matchedBy: gate.step1.matchedBy,
        },
        async onCommit(trx) {
          await sql`savepoint sp_evidence_auto_approve`.execute(trx);
          try {
            await inJobPhase("approve", () =>
              approveChangeRequestInTransaction(trx, {
                changeRequestId: changeRequest.id,
                reviewerUserId: null,
                reason: "evidence_gate_passed",
                evidence: evidenceRecord,
                conflictReason: null,
                prefetchedCatalog,
                targetTmdbSeasons,
                allowedStatuses: ["pending_evidence"],
                replacesAssociationId,
                enforceUnlockedCheck: true,
                now: ctx.now,
              }),
            );
            await sql`release savepoint sp_evidence_auto_approve`.execute(trx);
          } catch (error) {
            await sql`rollback to savepoint sp_evidence_auto_approve`.execute(trx);
            if (
              error instanceof MediaServiceError &&
              error.code === "INVALID_CHANGE_REQUEST_STATE"
            ) {
              return;
            }
            if (error instanceof MediaServiceError && error.code === "ASSOCIATION_LOCKED") {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: evidenceRecord,
                conflictReason: CONFLICT_REASONS.LOCKED_ASSOCIATION_CHALLENGED,
                decisionReason: error.message,
                now: ctx.now,
              });
              const lateConflicts = await findConflictingAssociations(trx, {
                mediaId: changeRequest.mediaId,
                targetExternalKey: changeRequest.targetExternalKey,
                namespace: changeRequest.namespace,
                nativeId: changeRequest.nativeId,
                replacesAssociationId,
              });
              for (const locked of lateConflicts.filter((entry) => entry.locked)) {
                await recordLockedAssociationAlertInTx(trx, {
                  mediaId: locked.mediaId,
                  associationId: locked.id,
                  changeRequestId: changeRequest.id,
                  namespace: changeRequest.namespace,
                  nativeId: changeRequest.nativeId,
                  existingNativeId: locked.nativeId,
                  detectedAt: checkedAt,
                });
              }
              return;
            }
            if (
              error instanceof MediaServiceError &&
              (error.code === "SEGMENT_OVERLAP" ||
                error.code === "INVALID_VARIANT" ||
                error.code === "INVALID_SEGMENTS" ||
                error.code === "SEGMENTS_NOT_ALLOWED_WITHOUT_BASELINE")
            ) {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: evidenceRecord,
                conflictReason: error.code.toLowerCase(),
                decisionReason: error.message,
                now: ctx.now,
              });
              return;
            }
            if (isAssociationKeyRace(error)) {
              await markChangeRequestNeedsReviewInTx(trx, {
                changeRequestId: changeRequest.id,
                evidence: evidenceRecord,
                conflictReason: "concurrent_association_write",
                decisionReason: `Concurrent write on ${error.constraint}: ${error.message}`,
                now: ctx.now,
              });
              return;
            }
            throw error;
          }
        },
      };
    }

    const primaryConflictCode = gate.conflicts[0]?.code ?? "evidence_gate_conflict";
    const summaryReason =
      gate.reasons.length > 0 ? gate.reasons.join("; ") : "evidence_gate_needs_review";

    return {
      status: "completed",
      result: {
        changeRequestId: changeRequest.id,
        decision: "needs_review",
        conflictReason: primaryConflictCode,
      },
      async onCommit(trx) {
        await markChangeRequestNeedsReviewInTx(trx, {
          changeRequestId: changeRequest.id,
          evidence: evidenceRecord,
          conflictReason: primaryConflictCode,
          decisionReason: summaryReason,
          now: ctx.now,
        });
      },
    };
  };
}

export { EVIDENCE_CHECK_JOB_TYPE };
