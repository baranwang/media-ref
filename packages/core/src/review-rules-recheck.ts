/**
 * Re-applies the review agent's code-enforced rejection rules to platform associations confirmed
 * before those rules existed (#296).
 *
 * A rule the review agent enforces in code (its approval and correction blockers) only stops new
 * submissions. An association approved under the older rules keeps serving clients until something
 * takes it down. This job is that something: each time `REVIEW_RULES_VERSION` goes up, every
 * confirmed platform association is read once more and checked against the rules that can be judged
 * from the association alone; one that breaks them is delisted with a revision naming the rule and
 * its evidence. Anything short of a clear hit (a transient fetch error, no runtimes to compare)
 * leaves the association as it is. The job calls no model, so a sweep costs one platform fetch and
 * at most a TMDB season fetch per mapped season.
 *
 * Besides the review agent's blockers, it re-applies evidence-gate rules that a confirmed mapping
 * can be judged by alone and that an approval made before them never saw (#359).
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
import {
  catalogRuntimeSeconds,
  derivativeWorkSignal,
  mappedEpisodeCount,
  mappedPositions,
  mappedSeasonNames,
} from "./derivative-work.ts";
import { reopenDemandsAfterSegmentMoveInTx } from "./demands.ts";
import { createEpisodeEvidence, EpisodeFetchError } from "./episode-evidence.ts";
import { splitInstallmentConflicts } from "./evidence-gate.ts";
import { loadCatalogEvidenceForMedia, writeDelistedRevisionInTx } from "./invalidation.ts";
import { enqueueJob, type JobExecutionOutcome, type JobHandler } from "./jobs.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import { isUuid } from "./media-service.ts";
import { createTmdbGateway, type TmdbGateway, type TmdbGatewayConfig } from "./tmdb.ts";

export const REVIEW_RULES_RECHECK_JOB_TYPE = "review_rules_recheck";

/**
 * The version of the rejection rules confirmed associations are checked against. Raise it when the
 * review agent's code-enforced rules tighten in a way `recheckSignal` can judge, so every confirmed
 * platform association is checked once more.
 * - 1: derivative works, by title, episode titles or episode runtime against TMDB's (#241, #290).
 * - 2: a show's regular broadcast (第N期上/下) on the catalog entry of an extra cut such as its
 *   纯享版 (#327).
 * - 3: parts of one installment (第1期(一)(二)) linearly mapped to separate catalog episodes the
 *   catalog does not list as those parts, the evidence gate's `segment_split_installment_entries`
 *   (#354, #359).
 */
export const REVIEW_RULES_VERSION = 3;

/** Associations queued per sweep. */
export const REVIEW_RULES_RECHECK_BATCH_SIZE = 25;
/** A check that gave up (its fetches kept failing) is queued again after this long. */
export const REVIEW_RULES_RECHECK_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Revision reason of an association taken down by this job; the rule and its evidence follow. */
export const DELISTED_BY_REVIEW_RULES_REASON = "delisted_by_review_rules_recheck";

/**
 * Queues a check for confirmed platform associations not yet checked under the current rules
 * version. The job rows are the record: a job whose key matches what the association is now (its
 * revision, its media, and its segments' coordinates and baselines) that completed, or is still
 * running, means it was checked; one that failed is retried a week later. A new revision (a segment
 * correction, an approval), a merge onto another media, or a placement that rebases its segments
 * all change what a check reads, so each gets a check of its own. Locked associations are left out,
 * as every take-down path leaves them (ADR 0004 §3).
 */
export async function enqueueReviewRulesRechecks(
  db: Db,
  {
    now,
    batchSize = REVIEW_RULES_RECHECK_BATCH_SIZE,
  }: {
    now: Date;
    batchSize?: number;
  },
): Promise<number> {
  const retryBefore = new Date(now.getTime() - REVIEW_RULES_RECHECK_RETRY_MS);
  const keyPrefix = `${REVIEW_RULES_RECHECK_JOB_TYPE}:v${REVIEW_RULES_VERSION}:`;
  const checkKey = sql<string>`${keyPrefix} || a.id::text
    || ':' || coalesce(a.current_revision_id::text, 'none')
    || ':' || a.media_id::text
    || ':' || md5(coalesce((
      select string_agg(
        concat_ws(':', s.season, s.episode_start, s.episode_end, s.target_episode_start, s.baseline),
        ',' order by s.season, s.episode_start, s.target_episode_start
      )
      from segments s where s.association_id = a.id
    ), ''))`;
  const rows = await db
    .selectFrom("associations as a")
    .select(["a.id", checkKey.as("check_key")])
    .where("a.status", "=", "confirmed")
    .where("a.is_external_id", "=", false)
    .where("a.locked", "=", false)
    .where("a.namespace", "in", [...PLATFORM_NAMESPACES])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("background_jobs")
            .select("id")
            .where("dedupe_key", "=", checkKey)
            .where((job) =>
              job.or([job("status", "!=", "failed"), job("updated_at", ">", retryBefore)]),
            ),
        ),
      ),
    )
    // Newest first: the latest approvals are the likeliest to predate a rule just added.
    .orderBy("a.created_at", "desc")
    .orderBy("a.id")
    .limit(batchSize)
    .execute();

  for (const row of rows) {
    await enqueueJob(db, {
      jobType: REVIEW_RULES_RECHECK_JOB_TYPE,
      payload: { associationId: row.id, rulesVersion: REVIEW_RULES_VERSION },
      dedupeKey: row.check_key,
      runAfter: now,
      maxAttempts: 3,
    });
  }
  return rows.length;
}

export interface ReviewRulesRecheckJobOptions {
  adapterRegistry?: AdapterRegistry;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
}

/** What the evidence check recorded on the change request that approved a revision. */
type ApprovalEvidence = {
  catalog?: {
    namespace?: unknown;
    canonicalId?: unknown;
    title?: unknown;
    originalTitle?: unknown;
    aliases?: unknown;
    seasonNames?: unknown;
  };
  gate?: { conflicts?: unknown };
} | null;

/** The evidence of the change request that approved `revisionId`, if one did. */
async function approvalEvidence(db: Db, revisionId: string | null): Promise<ApprovalEvidence> {
  if (!revisionId) return null;
  // A segment correction or a restore writes a revision with no request of its own; its approval
  // is the revision its restored_from_revision_id points at, as in the revocation path.
  const row = await db
    .selectFrom("association_revisions as r")
    .innerJoin("association_revisions as origin", (join) =>
      join.on(
        "origin.id",
        "=",
        sql<string>`coalesce(${sql.ref("r.restored_from_revision_id")}, ${sql.ref("r.id")})`,
      ),
    )
    .innerJoin("change_requests as cr", "cr.id", "origin.change_request_id")
    .select("cr.evidence")
    .where("r.id", "=", revisionId)
    .executeTakeFirst();
  const evidence: unknown =
    typeof row?.evidence === "string" ? JSON.parse(row.evidence) : row?.evidence;
  return typeof evidence === "object" && evidence !== null ? (evidence as ApprovalEvidence) : null;
}

/**
 * The titles the catalog side knows the media by: the media's own, and the catalog title and
 * aliases recorded when the current revision's approving change request was checked. A derivative marker in
 * any of them (a documentary called 「……解说」) is the catalog's own and does not count.
 */
function catalogTitles(
  media: { title: string; originalTitle?: string | null },
  evidence: ApprovalEvidence,
): string[] {
  const catalog = evidence?.catalog;
  const titles = [
    media.title,
    media.originalTitle ?? null,
    typeof catalog?.title === "string" ? catalog.title : null,
    typeof catalog?.originalTitle === "string" ? catalog.originalTitle : null,
    ...(Array.isArray(catalog?.aliases)
      ? catalog.aliases.filter((a): a is string => typeof a === "string")
      : []),
  ];
  return titles.filter((t): t is string => typeof t === "string" && t.length > 0);
}

/**
 * The season names the approval read, when it read them from the entry the media is checked against
 * now: a merge onto another media numbers its seasons otherwise.
 */
function recordedSeasonNames(
  catalog: { namespace: string; canonicalId: string },
  evidence: ApprovalEvidence,
): Record<number, unknown> | undefined {
  const recorded = evidence?.catalog;
  const names = recorded?.seasonNames;
  return recorded?.namespace === catalog.namespace &&
    recorded.canonicalId === catalog.canonicalId &&
    typeof names === "object" &&
    names !== null
    ? (names as Record<number, unknown>)
    : undefined;
}

/**
 * Whether the evidence gate already reported `code` when the approval was checked: the review agent
 * then approved over it (an overridable conflict), and the re-check does not second-guess that.
 */
function approvedOverConflict(evidence: ApprovalEvidence, code: string): boolean {
  const conflicts = evidence?.gate?.conflicts;
  return (
    Array.isArray(conflicts) &&
    conflicts.some(
      (c) => typeof c === "object" && c !== null && (c as { code?: unknown }).code === code,
    )
  );
}

export function createReviewRulesRecheckJobHandler(
  options: ReviewRulesRecheckJobOptions = {},
): JobHandler {
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();

  return async (ctx): Promise<JobExecutionOutcome> => {
    const associationId = ctx.job.payload.associationId;
    if (typeof associationId !== "string" || !isUuid(associationId)) {
      return {
        status: "failed",
        errorMessage: "review_rules_recheck job payload requires a valid associationId UUID",
      };
    }
    const rulesVersion = REVIEW_RULES_VERSION;
    const skip = (reason: string): JobExecutionOutcome => ({
      status: "completed",
      result: { associationId, rulesVersion, skipped: true, reason },
    });

    const association = await ctx.db
      .selectFrom("associations")
      .select([
        "id",
        "media_id",
        "namespace",
        "native_id",
        "status",
        "locked",
        "current_revision_id",
      ])
      .where("id", "=", associationId)
      .where("is_external_id", "=", false)
      .executeTakeFirst();
    if (!association) return skip("association_not_found");
    if (association.status !== "confirmed") return skip(`association_status_${association.status}`);
    // Not a check: fail it, so the sweep queues it again a week after it is unlocked (unlocking
    // changes nothing the check key covers).
    if (association.locked) return { status: "failed", errorMessage: "association_locked" };
    const adapter = adapterRegistry.get(association.namespace);
    if (!adapter || !isTier2Adapter(adapter)) return skip("adapter_cannot_fetch");

    let collection: CollectionEvidenceResult;
    try {
      collection = await adapter.fetchCollection(association.native_id, ctx.outbound);
    } catch (error) {
      return {
        status: "retry",
        errorMessage: error instanceof Error ? error.message : "review_rules_recheck_fetch_failed",
      };
    }
    if (collection.status === "transient_error") {
      return {
        status: "retry",
        ...(collection.retryAfterMs !== undefined ? { delayMs: collection.retryAfterMs } : {}),
        errorMessage: collection.reason,
      };
    }
    // A page gone is the invalidation re-check's to take down.
    if (collection.status === "not_found") return skip("collection_not_found");

    const [catalog, segmentRows] = await Promise.all([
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
        ])
        .where("association_id", "=", association.id)
        .orderBy("season", "asc")
        .orderBy("episode_start", "asc")
        .execute(),
    ]);
    if (!catalog) return skip("media_snapshot_unavailable");
    const segments = segmentRows.map((s) => ({
      season: s.season,
      episodeStart: s.episode_start,
      episodeEnd: s.episode_end,
      targetEpisodeStart: s.target_episode_start,
      baseline: s.baseline,
      nonLinear: Boolean(s.non_linear),
    }));

    // The review agent compares runtimes with the TMDB episodes of the seasons a submission maps;
    // fetch the same ones. A failed fetch is retried rather than read as "no runtime", since a
    // completed check is not repeated for this revision. Episodes TMDB lists without a runtime leave
    // the duration rule silent; so do segments in another catalog's numbering, whose seasons TMDB's
    // need not match.
    const gateway = options.tmdbGateway ?? createTmdbGateway(ctx.outbound, options.tmdbConfig);
    const episodes = createEpisodeEvidence(gateway, catalog, ctx.now);
    let withEpisodes;
    try {
      withEpisodes = await episodes.forCollection(collection.info, segments, "recheck");
    } catch (error) {
      if (error instanceof EpisodeFetchError)
        return { status: "retry", errorMessage: error.message };
      throw error;
    }
    const mappedSeasons = new Set(segments.map((s) => s.season));
    const runtime = segments.every((segment) => segment.baseline === "tmdb")
      ? catalogRuntimeSeconds(
          Object.entries(withEpisodes.seasonEpisodes ?? {})
            .filter(([season]) => mappedSeasons.has(Number(season)))
            .map(([, episodes]) => episodes),
        )
      : null;
    const seasonEpisodeCount = (season: number) =>
      catalog.seasons.find((s) => s.season === season)?.episodeCount ?? null;
    const positions = mappedPositions(
      segments,
      collection.info.featureEpisodes.length,
      seasonEpisodeCount,
    );
    const evidence = await approvalEvidence(ctx.db, association.current_revision_id);
    const derivative = (seasonNames: readonly string[]) =>
      derivativeWorkSignal(
        catalogTitles({ title: catalog.title, originalTitle: catalog.originalTitle }, evidence),
        collection.info,
        runtime,
        positions,
        mappedEpisodeCount(segments, seasonEpisodeCount),
        seasonNames,
      );
    let signal: { code: string; detail: string } | null = derivative([]);
    // A marker may be the mapped season's own name (带你看中国, #621), as the review agent reads it.
    if (signal?.code === "derivative_work_title" || signal?.code === "derivative_work_episodes") {
      let seasonNames = recordedSeasonNames(catalog, evidence);
      const tvId =
        catalog.namespace === "tmdb" ? catalog.canonicalId.match(/^tv:(\d+)$/)?.[1] : undefined;
      if (!seasonNames && tvId && segments.every((s) => s.baseline === "tmdb")) {
        try {
          seasonNames = (await gateway.fetchMediaSnapshotAndExternalIds("tv", tvId))?.seasonNames;
        } catch (error) {
          return {
            status: "retry",
            errorMessage: error instanceof Error ? error.message : "season_names_fetch_failed",
          };
        }
      }
      const names = mappedSeasonNames({ namespace: catalog.namespace, seasonNames }, segments);
      if (names.length > 0) signal = derivative(names);
    }

    // Parts of one installment mapped linearly, as the evidence gate now holds them (#359). It reads
    // the TMDB episodes of the linear segments' seasons as the evidence job does, so the catalog's
    // own titles and air dates can show it lists the parts; a catalog with no episode list (豆瓣)
    // falls back to the season's count. A failed fetch is retried, not read as "no episodes".
    if (!signal && !approvedOverConflict(evidence, "segment_split_installment_entries")) {
      const conflicts = splitInstallmentConflicts(withEpisodes, collection.info, segments);
      const split = conflicts.find(({ code }) => code === "segment_split_installment_entries");
      if (split) signal = { code: split.code, detail: split.message };
      else if (conflicts.length) return skip("segment_split_installment_unverified");
    }

    if (!signal) {
      return {
        status: "completed",
        result: { associationId, rulesVersion, outcome: "still_valid" },
      };
    }

    const reason = `${DELISTED_BY_REVIEW_RULES_REASON}: ${signal.code}: ${signal.detail}`;
    return {
      status: "completed",
      result: {
        associationId,
        rulesVersion,
        outcome: "delisted",
        rule: signal.code,
        detail: signal.detail,
        checkedRevisionId: association.current_revision_id,
      },
      async onCommit(trx) {
        await acquireAdvisoryLock(
          trx,
          ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE,
          `${association.media_id}:${association.namespace}`,
        );
        // Only the revision checked here is taken down. A newer revision has its own dedupe key, so
        // the next sweep checks it; a lock taken meanwhile keeps it out of every sweep.
        const current = await trx
          .selectFrom("associations")
          .select(["id", "variant_id"])
          .where("id", "=", association.id)
          .where("media_id", "=", association.media_id)
          .where("status", "=", "confirmed")
          .where("locked", "=", false)
          .where("current_revision_id", "is not distinct from", association.current_revision_id)
          .forUpdate()
          .executeTakeFirst();
        if (!current) return;
        await writeDelistedRevisionInTx(trx, { association: current, reason, now: ctx.now });
        // A demand it fulfilled opens again once nothing else covers it, explorable now: the
        // platform was not searched and found empty, so exploration may still find the feature.
        await reopenDemandsAfterSegmentMoveInTx(trx, {
          mediaId: association.media_id,
          seasons: segments.map((s) => s.season),
          namespaceGroup: "platform",
          now: ctx.now,
        });
      },
    };
  };
}
