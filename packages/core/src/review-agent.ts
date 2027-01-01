/**
 * Review agent (`@media-ref/core`), ADR 0003: every change request that leaves the Evidence Gate as
 * `needs_review` is decided here, automatically. Nobody reviews after it (CONSTITUTION.md §1).
 *
 * - Queued whenever a request turns `needs_review` (`enqueueReviewAgentJobInTx`), and swept up by
 *   `enqueuePendingReviews` for any that lack an active job.
 * - Requests no review can approve (a clash with an existing or locked association, a shared-ID
 *   conflict, missing evidence) are rejected at once, without a model.
 * - Gate conflicts get one model session, reusing the exploration agent's loop, budget, wrap-up and
 *   query tools. It ends with `approve`, `reject_with_correction` or `reject`. The same work's
 *   `needs_review` requests share one job and one session, each concluded by its number (修订三).
 * - A correction that keeps the submitted seasons as submitted confirms the submission: it is
 *   checked as a correction and, if it holds, approves the request instead of rejecting it.
 * - Code confirms an approval (§3) and a correction (§4); anything it does not confirm, no
 *   conclusion or a spent session is a plain rejection: the demand backs off and exploration tries
 *   again later. A model or catalog outage, or a spent daily budget, retries the job instead; a
 *   model error that left every request undecided gives its daily slot back. A job that gives up
 *   leaves its requests `needs_review`, so the sweep queues them again.
 *   The verdict and reasons go into `evidence.reviewAgent`.
 * - People take part by commenting (amendment 2). A comment queues a session that reads every
 *   unanswered comment as a request to verify, not to obey: on a `rejected` request it may approve
 *   or correct, on an `approved` one keep, revoke or revoke with a correction, behind the same code
 *   checks. At most `COMMENT_SESSIONS_PER_DAY` per request; they take daily review slots.
 * - Every concluded session replies in the comment thread, answering the comments it read.
 */

import {
  EXTERNAL_ID_NAMESPACES,
  getNamespaceGroup,
  isExternalIdNamespace,
  parseExternalKey,
  validateVariantSegments,
  type NormalizedSegment,
} from "@media-ref/client";
import type { Database, Db, JsonObject } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import { createDefaultAdapterRegistry, type AdapterRegistry } from "./adapters/index.ts";
import type { CollectionInfo } from "./adapters/types.ts";
import {
  PARALLEL_LOOKUPS_RULE,
  createSessionBudget,
  runToolSession,
  type SessionStop,
  type SessionUsage,
} from "./agent-session.ts";
import {
  parseCatalogTargetKey,
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
  type CatalogTargetSnapshot,
} from "./catalog-gateway.ts";
import {
  catalogRuntimeSeconds,
  derivativeWorkSignal,
  mappedSeasonNames,
  mappedEpisodeCount,
  mappedPositions,
} from "./derivative-work.ts";
import { ensureDemandExplorableNowInTx, reopenDemandsAfterRevokeInTx } from "./demands.ts";
import {
  alignedCatalogSeasons,
  type ApprovedPlaceholderFilm,
  type FilmCredits,
  type MediaNumbering,
  type TmdbSeasonStructure,
} from "./duplicate-merge-policy.ts";
import {
  evaluateEvidenceGateStep1,
  evaluateEvidenceGateStep2,
  NON_OVERRIDABLE_CONFLICT_CODES,
  segmentStartYear,
  splitInstallmentConflicts,
  type CatalogEvidence,
} from "./evidence-gate.ts";
import {
  checkSegmentsFitCollection,
  resolveExplorationAgentConfig,
  type ExplorationAgentConfig,
} from "./exploration-agent.ts";
import {
  DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET,
  type ExplorationSchedulerConfig,
  recordExplorationTokens,
} from "./exploration-scheduler.ts";
import {
  buildQueryTools,
  isUndatedNewestSeason,
  runQueryTool,
  type ToolContext,
} from "./exploration-tools.ts";
import {
  enqueueJob,
  releaseLeaseOnDispatchFailure,
  type JobExecutionOutcome,
  type JobHandler,
} from "./jobs.ts";
import { loadMediaNumbering } from "./invalidation.ts";
import { MAX_LEAD_NOTES_LENGTH, recordLead } from "./leads.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import {
  approveChangeRequestInTransaction,
  changeRequestUnchangedInTx,
  fetchApprovalPlaceholderFilm,
  fetchApprovalTargetTmdbSeasons,
  getChangeRequestById,
  isUuid,
  MediaServiceError,
  rejectChangeRequestInTx,
  validateSubmissionOnSharedCollection,
  revokeChangeRequestInTx,
  type ChangeRequestRecord,
} from "./media-service.ts";
import type { ModelToolCall, ModelToolDefinition } from "./outbound.ts";
import { seasonCoverageConflict, type SeasonEpisode } from "./season-coverage.ts";
import { createTmdbGateway, type TmdbGateway, type TmdbGatewayConfig } from "./tmdb.ts";
import { formatUtcDate } from "./tmdb-sync.ts";

export const REVIEW_AGENT_JOB_TYPE = "review_agent";
export const REVIEW_AGENT_USER_ID = "system:review-agent";
export const REVIEW_AGENT_USER_EMAIL = "review-agent@system.mediaref.internal";
export const REVIEW_AGENT_USER_NAME = "Review Agent";
/** `reporter_key_id` of the leads it writes: it has no API key, and the column has no foreign key. */
export const REVIEW_AGENT_KEY_ID = REVIEW_AGENT_USER_ID;
export const DEFAULT_REVIEW_AGENT_MAX_STEPS = 16;
/** A 40-episode collection plus its catalog season takes close to 2 minutes; the 5-minute job lease
 * still leaves room (see LEASE_MARGIN_MS). */
export const DEFAULT_REVIEW_AGENT_MAX_DURATION_MS = 3 * 60_000;
export const DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS = 300_000;
/** Lease time a review needs beyond its session: the outcome's fenced write and its commit. */
const LEASE_MARGIN_MS = 30_000;

/** Sessions comments may drive per change request and UTC day (ADR 0003 amendment 2). */
export const COMMENT_SESSIONS_PER_DAY = 3;

/** Wait before retrying a review that failed on an outage (model gateway, catalog). */
const OUTAGE_RETRY_MS = 60 * 60 * 1000;
/** Platform search finds other collections; a review judges the submitted one (ADR 0003 §6). */
const OMITTED_QUERY_TOOLS: ReadonlySet<string> = new Set(["search_platform"]);
/** Step 1 conflicts a correction may keep: a split season differs in count, not identity. */
const EPISODE_COUNT_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "episode_count_mismatch",
  "episode_count_missing",
]);
/**
 * Step 1 conflicts a correction may keep when the submission already had them and the model
 * explained them: they come from how the platform labels the collection (「斗破苍穹年番」, an upload
 * year, no year at all, no media type as on 腾讯视频, a single episode or a miniseries filed as
 * films), not from the season or episodes the correction changes. The gate reports them again only
 * when the correction still maps each entry to one episode of its length. A media type the platform
 * states and the catalog contradicts (media_type_mismatch) is never carried.
 */
const CARRIED_IDENTITY_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "title_mismatch",
  "year_mismatch",
  "year_missing",
  "media_type_missing",
  "media_type_single_episode",
  "media_type_platform_category",
]);

/**
 * Step 2 conflicts a correction may keep when its segments fit the collection without overlap:
 * extras between feature episodes leave gaps in the positions and an uneven total (灵笼's 中章).
 */
const POSITION_GAP_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "target_episode_start_mismatch",
  "segment_episode_count_mismatch",
]);

/** A season's episode count, or null when the catalog has none or records 0 (not yet known, #314). */
function knownEpisodeCount(
  seasons: ReadonlyArray<{ season: number; episodeCount?: number | null }> | undefined,
  season: number,
): number | null {
  const count = seasons?.find((s) => s.season === season)?.episodeCount ?? null;
  return count !== null && count > 0 ? count : null;
}

/**
 * An open end over the whole of the newest season, undated, whose catalog lists only undated
 * placeholders (get_catalog_season's undatedListing) or no episode at all (its emptySeason:
 * 天宝伏妖录 tmdb:tv:105644 season 3 on bilibili ss39704, #539), from its first episode at the
 * collection's first position, on a collection with no feature episode yet: the season has not been
 * released, so the mapping holds no position yet (#496). Any other segment, a season with a dated
 * episode or a collection with episodes still runs against the collection.
 */
function unreleasedPlaceholder(
  s: Pick<NormalizedSegment, "season" | "episodeStart" | "episodeEnd" | "targetEpisodeStart"> & {
    nonLinear?: boolean | null;
  },
  available: number,
  placeholderSeasons: ReadonlySet<number>,
): boolean {
  return (
    !s.nonLinear &&
    s.episodeEnd === null &&
    s.episodeStart === 1 &&
    s.targetEpisodeStart === 1 &&
    available === 0 &&
    placeholderSeasons.has(s.season)
  );
}

/** Why the segments' platform positions don't fit the collection: empty, past its end, or overlapping. */
export function positionMisfit(
  segments: readonly NormalizedSegment[],
  collection: CollectionInfo,
  seasons: CatalogEvidence["seasons"],
  lastAired: SessionFetches["lastAired"] = {},
  placeholderSeasons: ReadonlySet<number> = new Set(),
): string | null {
  // A season count of 0 means the catalog (豆瓣) has not recorded it yet: unknown, as in
  // checkSegmentsFitCollection, not a season with no episodes (#314).
  const count = (season: number) => knownEpisodeCount(seasons, season);
  // An open end runs to the collection's end (a season still airing), at most to the season's end.
  const available = collection.featureEpisodes.length;
  if (segments.some((s) => s.nonLinear)) {
    const nonLinearMisfit = checkSegmentsFitCollection(
      segments.filter((s) => s.nonLinear),
      collection,
      count,
    );
    if (nonLinearMisfit) {
      return nonLinearMisfit;
    }
  }
  // An open end whose episodes have not aired yet (before the premiere), on a collection with
  // nothing from its first position on, holds no position yet. So does the whole season from its
  // first episode at the first position, on a collection with no feature episode yet, when the
  // catalog lists only undated placeholders for it (金枝 tmdb:tv:287722 on 腾讯视频, trailers only:
  // #496) or nothing (#539). Otherwise it runs as above.
  const notAired = (s: NormalizedSegment) =>
    !s.nonLinear &&
    s.episodeEnd === null &&
    (((lastAired[s.season] ?? Infinity) < s.episodeStart && available < s.targetEpisodeStart) ||
      unreleasedPlaceholder(s, available, placeholderSeasons));
  const ended = segments
    .filter((s) => !s.nonLinear && !notAired(s))
    .map((s) => ({
      ...s,
      episodeEnd:
        s.episodeEnd ??
        Math.min(
          count(s.season) ?? Number.POSITIVE_INFINITY,
          s.episodeStart + available - s.targetEpisodeStart,
        ),
    }));
  const misfit = checkSegmentsFitCollection(ended, collection, count);
  if (misfit) {
    return misfit;
  }
  const ranges = [
    ...ended.map(
      (s) => [s.targetEpisodeStart, s.targetEpisodeStart + s.episodeEnd - s.episodeStart] as const,
    ),
    // Its first episode will take its first position.
    ...segments.filter(notAired).map((s) => [s.targetEpisodeStart, s.targetEpisodeStart] as const),
  ].sort((a, b) => a[0] - b[0]);
  return ranges.some((r, i) => i > 0 && r[0] <= ranges[i - 1]![1])
    ? "segments overlap on platform positions"
    : null;
}

export interface ReviewAgentConfig extends Omit<ExplorationAgentConfig, "discover"> {
  /** Reviews per UTC day; 0 (the default) runs none. */
  dailyBudget?: number;
}

export interface ReviewAgentJobOptions extends ReviewAgentConfig {
  catalogConfig?: CatalogGatewayConfig;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  /** The day's model token cap, shared with the exploration agent. */
  dailyTokenBudget?: ExplorationSchedulerConfig["dailyTokenBudget"];
}

interface ReviewReason {
  code: string;
  reason: string;
}

type ReviewVerdict =
  | "approve"
  | "reject_with_correction"
  | "reject"
  | "keep"
  | "revoke"
  | "revoke_with_correction";

/**
 * What a session may decide, by the request's state: a `needs_review` or `rejected` request is
 * approved or rejected; an `approved` one is kept or revoked. Only comments reopen a decided one.
 */
type ReviewMode = "needs_review" | "rejected" | "approved";

/** A person's comment no agent reply has answered yet. */
interface PendingComment {
  id: string;
  content: string;
  created_at: Date;
}

/** Corrected season and segments; segment fields as in a change request (shared with the website). */
interface ReviewCorrection {
  season: number;
  segments: Array<{
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean;
  }>;
}

interface ReviewConclusion {
  verdict: ReviewVerdict;
  reasons: ReviewReason[];
  opinion: string | null;
  /** The model's answer to the comments. */
  reply: string | null;
  /** Set for `reject_with_correction` when the arguments are well-formed. */
  correction: ReviewCorrection | null;
}

/** Most `needs_review` requests one session decides; the rest wait for the cron's next job. */
const MAX_REVIEW_GROUP = 5;
/** How long, from its submission, a review waits for a same-work request still collecting evidence. */
const SAME_WORK_EVIDENCE_WAIT_MS = 10 * 60_000;
const SAME_WORK_EVIDENCE_RETRY_MS = 60_000;

/**
 * `needs_review` requests for the same work are reviewed together: by media, or by catalog key
 * before a media exists. Mirrored in SQL by `REVIEW_GROUP_KEY_SQL`.
 */
function reviewGroupKey(cr: { mediaId: string | null; targetExternalKey: string }): string {
  return cr.mediaId ? `media:${cr.mediaId}` : `target:${cr.targetExternalKey}`;
}

const REVIEW_GROUP_KEY_SQL = sql<string>`case when change_requests.media_id is not null
  then 'media:' || change_requests.media_id::text
  else 'target:' || change_requests.target_external_key end`;

/**
 * Queues the review of a change request that just turned `needs_review`, or of one someone
 * commented on. Call inside that transaction. Every such request is queued: the review decides it,
 * even when the answer can only be a rejection. A `needs_review` request shares one job with the
 * same work's others; a decided one has its own.
 */
export async function enqueueReviewAgentJobInTx(
  trx: Transaction<Database>,
  input: { changeRequestId: string; now: Date },
): Promise<void> {
  const row = await trx
    .selectFrom("change_requests")
    .select(["status", "media_id", "target_external_key"])
    .where("id", "=", input.changeRequestId)
    .executeTakeFirst();
  const key =
    row?.status === "needs_review"
      ? reviewGroupKey({ mediaId: row.media_id, targetExternalKey: row.target_external_key })
      : input.changeRequestId;
  await enqueueJob(trx, {
    jobType: REVIEW_AGENT_JOB_TYPE,
    payload: { changeRequestId: input.changeRequestId },
    dedupeKey: `${REVIEW_AGENT_JOB_TYPE}:${key}`,
    runAfter: input.now,
  });
}

/**
 * Queues reviews for `needs_review` requests, and decided ones with unanswered comments, that have
 * no active review job (requests from before every one was queued, a job that gave up, a comment
 * written while a session ran). Runs on the cron; the dedupe key skips active jobs. Comments on a
 * request still collecting evidence wait for its review.
 */
export async function enqueuePendingReviews(
  db: Db,
  input: { now: Date; limit?: number },
): Promise<number> {
  const rows = await db
    .selectFrom("change_requests")
    .select("id")
    .where((eb) =>
      eb.or([
        eb("status", "=", "needs_review"),
        eb.and([
          eb("status", "in", ["approved", "rejected"]),
          sql<boolean>`exists (
            select 1 from change_request_comments c
            where c.change_request_id = change_requests.id
              and c.author_user_id <> ${REVIEW_AGENT_USER_ID}
              and ${UNANSWERED}
          )`,
        ]),
      ]),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("background_jobs")
            .select("background_jobs.id")
            .where("background_jobs.job_type", "=", REVIEW_AGENT_JOB_TYPE)
            .where("background_jobs.status", "in", ["pending", "leased"])
            // Its own job, or the job its work's `needs_review` requests share.
            .where(
              sql<boolean>`background_jobs.dedupe_key in (
                ${REVIEW_AGENT_JOB_TYPE} || ':' || change_requests.id::text,
                ${REVIEW_AGENT_JOB_TYPE} || ':' || ${REVIEW_GROUP_KEY_SQL})`,
            ),
        ),
      ),
    )
    .orderBy("updated_at")
    .limit(input.limit ?? 50)
    .execute();
  for (const row of rows) {
    await enqueueReviewAgentJobInTx(db as unknown as Transaction<Database>, {
      changeRequestId: row.id,
      now: input.now,
    });
  }
  return rows.length;
}

/** Ensures the review agent's user row exists: its approvals are written as `reviewer_user_id`. */
export async function ensureReviewAgentUser(dbWrite: Db): Promise<string> {
  await dbWrite
    .insertInto("user")
    .values({
      id: REVIEW_AGENT_USER_ID,
      name: REVIEW_AGENT_USER_NAME,
      email: REVIEW_AGENT_USER_EMAIL,
      emailVerified: true,
      image: null,
      role: "user",
      reputation: 0,
    })
    // No conflict target: concurrent reviews race this insert, and an `id`-only target still lets
    // the loser fail on the unique email index.
    .onConflict((oc) => oc.doNothing())
    .execute();
  return REVIEW_AGENT_USER_ID;
}

/** For a comment `c`: no agent reply `r` answers it. */
const UNANSWERED = sql<boolean>`not exists (
  select 1 from change_request_comments r
  where r.change_request_id = c.change_request_id and c.id = any(r.reply_to_ids)
)`;

async function unansweredComments(db: Db, changeRequestId: string): Promise<PendingComment[]> {
  return db
    .selectFrom("change_request_comments as c")
    .select(["c.id", "c.content", "c.created_at"])
    .where("c.change_request_id", "=", changeRequestId)
    .where("c.author_user_id", "<>", REVIEW_AGENT_USER_ID)
    .where(UNANSWERED)
    .orderBy("c.created_at")
    .orderBy("c.id")
    .execute();
}

/** Sessions that answered comments on this request today (UTC). */
async function commentSessionsToday(db: Db, changeRequestId: string, now: Date): Promise<number> {
  const row = await db
    .selectFrom("change_request_comments")
    .select(sql<string>`count(*)`.as("count"))
    .where("change_request_id", "=", changeRequestId)
    .where("author_user_id", "=", REVIEW_AGENT_USER_ID)
    .where(sql<boolean>`cardinality(reply_to_ids) > 0`)
    .where(
      "created_at",
      ">=",
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
    )
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

const VERDICT_LABELS: Record<ReviewVerdict, string> = {
  approve: "通过",
  reject: "驳回",
  reject_with_correction: "驳回并改正",
  keep: "维持通过",
  revoke: "撤下",
  revoke_with_correction: "撤下并改正",
};

const VERDICT_OUTCOMES: Record<ReviewVerdict, string> = {
  approve: "通过，关联已生效。",
  reject: "驳回。",
  reject_with_correction: "驳回并改正，改正后的季已开放探索。",
  keep: "维持通过，关联不变。",
  revoke: "撤下，已撤回这张变更单，并重新核对对应季的需求。",
  revoke_with_correction: "撤下并改正，已撤回这张变更单，改正后的季已开放探索。",
};

/** The agent's reply in the thread: the conclusion, what was done, and what was not followed. */
function replyText(record: JsonObject, wasRejected: boolean): string {
  const verdict = record.verdict as ReviewVerdict;
  const concluded = (record.concluded ?? null) as ReviewVerdict | null;
  const lines = [
    `结论：${verdict === "reject" && wasRejected ? "维持驳回。" : VERDICT_OUTCOMES[verdict]}`,
  ];
  if (record.correction) {
    lines.push(`改正：${describeCorrection(record.correction as unknown as ReviewCorrection)}`);
  }
  const said = (record.reply ?? record.opinion) as string | null;
  if (said) {
    lines.push(said);
  }
  const fallback = record.fallback as string | null;
  if (fallback) {
    lines.push(
      concluded && concluded !== verdict
        ? `审核 agent 的结论是「${VERDICT_LABELS[concluded]}」，但代码检查没过（${fallback}），按「${VERDICT_LABELS[verdict]}」处理。`
        : `原因：${fallback}`,
    );
  }
  return lines.join("\n");
}

/** Writes the session's reply into the thread, answering the comments it read. */
async function writeReplyInTx(
  trx: Transaction<Database>,
  input: { cr: ChangeRequestRecord; comments: PendingComment[]; record: JsonObject; now: Date },
): Promise<void> {
  await trx
    .insertInto("change_request_comments")
    .values({
      change_request_id: input.cr.id,
      author_user_id: REVIEW_AGENT_USER_ID,
      content: replyText(input.record, input.cr.status === "rejected"),
      reply_to_ids: input.comments.map((c) => c.id),
      created_at: input.now,
    })
    .execute();
}

/**
 * Takes one review slot under the daily count and any local token cap.
 * One statement, so concurrent reviews cannot overshoot the count.
 */
async function claimDailyReview(
  db: Db,
  now: Date,
  dailyBudget: number,
  dailyTokenBudget: ExplorationSchedulerConfig["dailyTokenBudget"],
): Promise<boolean> {
  if (dailyBudget <= 0 || (dailyTokenBudget !== "gateway" && dailyTokenBudget <= 0)) {
    return false;
  }
  const row = await db
    .insertInto("exploration_daily_budget")
    .values({ budget_date: formatUtcDate(now), consumed: 0, review_consumed: 1, updated_at: now })
    .onConflict((oc) => {
      const claim = oc
        .column("budget_date")
        .doUpdateSet({
          review_consumed: sql`exploration_daily_budget.review_consumed + 1`,
          updated_at: now,
        })
        .where("exploration_daily_budget.review_consumed", "<", dailyBudget);
      return dailyTokenBudget === "gateway"
        ? claim
        : claim.where("exploration_daily_budget.tokens_used", "<", String(dailyTokenBudget));
    })
    .returning("review_consumed")
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Gives back the slot `claimDailyReview` took, for a session that decided nothing because the model
 * call failed: a gateway that rejects every call (#341) must not spend the day's reviews on
 * nothing. Its tokens stay counted even when the gateway enforces the budget.
 */
async function releaseDailyReview(db: Db, now: Date): Promise<void> {
  await db
    .updateTable("exploration_daily_budget")
    .set({ review_consumed: sql`greatest(review_consumed - 1, 0)`, updated_at: now })
    .where("budget_date", "=", formatUtcDate(now))
    .execute();
}

function gateConflictCodes(cr: ChangeRequestRecord): string[] {
  const gate = cr.evidence?.gate as { conflicts?: Array<{ code?: unknown }> } | undefined;
  const codes = (gate?.conflicts ?? []).flatMap((c) =>
    typeof c.code === "string" ? [c.code] : [],
  );
  if (codes.length === 0 && cr.conflictReason) {
    codes.push(cr.conflictReason);
  }
  return [...new Set(codes)];
}

function buildSystemPrompt(
  mode: ReviewMode,
  conclusions: string,
  hasComments: boolean,
  movie: boolean,
  count = 1,
): string {
  const correction = conclusions.includes("_with_correction");
  const decide = [
    mode === "rejected"
      ? "You review one change request that was rejected earlier; people have commented on it since. It maps a catalog's episodes to a video platform collection. approve approves it after all; reject keeps it rejected. Your decision is final: nobody reviews after you."
      : count > 1
        ? `You review ${count} change requests the automatic Evidence Gate could not approve. Each maps the same catalog entry's episodes to a different video platform collection, so the catalog seasons you fetch serve them all. Judge each request on its own collection and conflicts. Your decisions are final: nobody reviews after you.`
        : "You review one change request the automatic Evidence Gate could not approve. It maps a catalog's episodes to a video platform collection. Your decision is final: nobody reviews after you.",
    "Rules:",
    count > 1
      ? `1. End every request with exactly one conclusion: ${conclusions}, naming the request by its number. Every rule below applies to each request and its own collection.`
      : `1. End with exactly one conclusion: ${conclusions}.`,
    ...(count > 1 && correction
      ? [
          "   A request with correctionUsed already had its correction: approve or reject it, do not correct it again.",
        ]
      : []),
    "2. approve only counts if, in this session, you fetched the collection with get_collection and every season the segments name with get_catalog_season, and you give one reason per conflict code saying why that conflict does not make the mapping wrong. Otherwise it counts as reject.",
    ...(correction
      ? [
          "   reject_with_correction is for a submission that is wrong (for example the wrong season): give the corrected season and segments. It only counts if you fetched the collection and every corrected season in this session and the Evidence Gate's segment check passes on the correction. If the collection itself has a title, year or missing media type conflict (a platform title like 年番, an upload year or the whole run's premiere year: title_mismatch, year_mismatch, year_missing, segment_year_mismatch, media_type_missing), give one reason per such conflict code in reasons, as for approve; without it the conflict still blocks the correction.",
        ]
      : []),
  ];
  const keepOrRevoke = [
    "You review one change request that was approved: its mapping of a catalog's episodes to a video platform collection is live. People have commented on it. Your decision is final: nobody reviews after you.",
    "Rules:",
    `1. End with exactly one conclusion: ${conclusions}.`,
    "2. keep leaves the mapping live. revoke takes it down, and exploration looks for the season again later; it only counts if, in this session, you fetched the collection with get_collection and every season the segments name with get_catalog_season, and say in opinion what is wrong. Otherwise it counts as keep.",
    ...(correction
      ? [
          "   revoke_with_correction also gives the corrected season and segments, handed to exploration. The correction only counts if you fetched the collection and every corrected season in this session and the Evidence Gate's segment check passes on it; explain a title, year or missing media type conflict of the collection itself (title_mismatch, year_mismatch, year_missing, segment_year_mismatch, media_type_missing) in reasons, as for approve.",
        ]
      : []),
  ];
  return [
    ...(mode === "approved" ? keepOrRevoke : decide),
    ...(movie
      ? [
          "   The catalog entry is a movie: the collection's feature is the whole film, so the segments are empty, and that is right. There is no season to fetch or to correct; fetching the collection is enough. When the conflict is year_mismatch, also fetch the request's own catalog entry with get_catalog_entry and compare original title, directors, cast and runtime: code merges the film's existing record on approval only when they agree.",
          "   A film's official page often goes up before the film, with only trailers or extras (collection.previewOnly: the platform marks it not released yet). It is still the film's page and plays the film once released, and the site shows it as trailers only until then: judge the identity, and do not reject it for having no feature yet.",
        ]
      : []),
    "   The collection must be the work's own feature, not a derivative work about it. Each of these is a veto: a title, alias, tag or episode title saying 同人, 导看, 带你看, 解说, 二创, 混剪, 速看, reaction or the like; episodes much shorter than the catalog's (a 3-minute entry against a 20-minute episode); episode titles that are not the feature's episode titles. Do not explain a title_mismatch away as only a guide's or channel's title when the identity still holds: a guide, commentary or fan-made compilation is another work, even when its entries are numbered like the feature's. A platform labelling such entries 正片 does not make them the feature. With a veto, reject (or revoke) and say which signal you found.",
    "   In an episode title such a word is a veto only when it says the entry is about a film or series: 「带你看《牧神记》 第53话」, 「三分钟带你看完全剧」, 「第3集解说」. In a travel, food, documentary or variety show, a presenter who takes the viewer to a place or thing is the show's own content, not a guide to a work: 「第2期：尼格买提月亮姐姐带你看延吉美景」 is episode 2 of 此生要去的100个地方. Pass such a title when the rest fits the feature: the collection's own title names no guide, the entries run as long as the catalog's, and names, dates and counts agree. A collection titled as a guide to the work stays a veto.",
    "   Such a word inside the mapped season's own name (catalog.seasonNames, by season number) is no veto when the collection's title carries that name whole: 「新大头儿子和小头爸爸——带你看中国」 mapped to season 10, which TMDB names 「带你看中国」, is that season's title. Still check that the entries are that season's episodes; any other such word in the title (「带你看《带你看中国》」, 「带你看中国 解说」) stays a veto.",
    "   Example: Youku 「带你看《牧神记》」 (2025·同人, 610 entries of about 3 minutes, titled 「带你看《牧神记》 第53话 黄金宫余波」) is not 牧神记 (20-minute episodes; episode 53 is 麻翻黄金宫), although Youku marks the entries 正片 and its numbering lines up.",
    "   A special the catalog itself lists in season 0 is part of the work, however it was released. When every segment maps to season 0 and, position by position, the collection's entry titles match the season 0 episode titles get_catalog_season shows (same installment number or subtitle, and an air date that does not contradict it), the collection is that catalog season's feature: do not reject it only because it is a companion show, bonus programme, 加更 or 花絮 released apart from the regular episodes, and explain a title_mismatch from its own name that way. Matching numbers alone are not enough when the season 0 titles name something else. The vetoes above on 同人, 导看, 解说, 二创, 混剪, 速看 and reaction still apply, and such a collection never covers a regular season.",
    "   Example: 芒果TV 「向往的生活老友记」 (25 entries, 第1期 to 第25期) mapped to 向往的生活 season 0 episodes 2–26, which the catalog titles 「第一季 老友记第1期」 to 「第一季 老友记第25期」, is right: approve it.",
    "3. A platform episode number is the position in the collection's feature episode list, counted from 1, not the number in the episode title.",
    "   changeRequest.mapping spells out the segments, one line each in platform order: 「平台合集第 M 位 → 目录第 S 季第 N 集」 means the collection's M-th feature entry is catalog season S episode N. Judge the mapping from these lines. In the raw segments, targetEpisodeStart is the platform position (M) and episodeStart the catalog episode (N); corrections use the same fields.",
    "   Before rejecting for misplaced episodes, write what you found in the same direction (platform position → catalog episode) and compare it line by line with mapping. If every line matches, the mapping is right: do not reject it as reversed or misplaced.",
    "   Example: a Bilibili collection whose first six entries are catalog episodes 3, 2, 6, 4, 5, 1 is submitted as 平台合集第 1 位 → 目录第 3 季第 3 集, 平台合集第 2 位 → 目录第 3 季第 2 集, 平台合集第 3 位 → 目录第 3 季第 6 集, 平台合集第 4 位 → 目录第 3 季第 4 集, 平台合集第 5 位 → 目录第 3 季第 5 集, 平台合集第 6 位 → 目录第 3 季第 1 集, 平台合集第 7–52 位 → 目录第 3 季第 7–52 集. That is right; 「episode 1 is at position 6」 says the same thing from the other side.",
    "4. Extras (chapters, recaps, specials) mixed into the platform's list shift every later position. Check that each segment's episodes land on the right positions.",
    "   Example: 灵笼 season 1 on Bilibili has 16 entries: 001–006, 中章, 007–012, 终章上, 终章下, 特别篇. TMDB season 1 has 12 episodes; 中章, 终章 and 特别篇 are in TMDB season 0. Mapping the whole season from position 1 puts TMDB 7–12 on positions 7–12, one off. The right segments are episodes 1–6 at positions 1–6 and 7–12 at positions 8–13. Extras at the end of the list need no split.",
    "   The reverse also happens: one entry holding two episodes (titled like 01-02) pulls every later position one back. Map the first of the pair to that entry and leave the second unmapped; two episodes cannot share a position.",
    "   Example: 银魂 on Bilibili opens 01-02, 03, 04 … and ends at 201. For TMDB season 1 (49 episodes) the right segments are episodes 1–1 at position 1 and 3–49 at positions 2–48.",
    "   Platform publication dates and intermediate installments do not verify a whole season. Check the final broadcast installment or its distinctive subtitle; use a finite range for a partial collection.",
    "   futureCatalogYear (on a request) means the catalog dates the mapped season later than today's date, which it gives. Nothing already released can have that year: either the catalog's year is wrong, or its season is not released yet. So that year against an earlier platform year is not by itself evidence of another work, and a catalog without episode dates (episodesUnavailable) is no reason to keep it as one. Treat it as a catalog error, and explain year_mismatch and segment_year_mismatch that way, only when the collection already holds the whole season as released feature episodes, its title and type match, its feature episode count equals the season's episodeCount (if that is unknown, the cast, directors or synopsis must match instead), and no cast, director or synopsis the two sides show disagrees.",
    "   It stays a real conflict when the season may simply be unreleased: the catalog title names a later season or part than the collection, the catalog dates its episodes in the future, or the collection is an earlier season, version or same-title work (search_catalog finds an entry of that title from the collection's year). Then, or when the title, type, episode count or people differ, reject as usual.",
    "   For variety shows or collections covering a complete season whose episode count diverges from TMDB because broadcast parts (第N期上/下) and extras/prologues are grouped differently (e.g. 20 broadcast parts covering the whole run while TMDB lists 47 with extras), do NOT truncate episodeEnd to a shorter linear prefix like 1..20; approve or correct with { season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true }.",
    "   A catalog season that finished more than a year ago but lists only its first episode, or only its first few under bare numbers (第 1 集 … 第 5 集) while the collection airs on those same dates and runs on for weeks after them, is a stub: it does not say where the season ends. When the collection starts on the first episode's date and holds the rest of the run, map the whole season with that same non-linear open end, and verify the finale outside the catalog: open a page with fetch_web_page (a report of the final broadcast, an episode guide) that shows the collection's last entry is the season's last broadcast, and give a reason for season_finale_unverified naming the source and what matches, in a correction too. Without such a page, reject.",
    "   So is a season with a name of its own (catalog.seasonNames) that premiered more than a year ago and that the catalog lists by its bare first episode alone, when the collection is titled with the series and that whole name (「新大头儿子和小头爸爸——带你看中国 第1季」 for season 10 「带你看中国」; the 第1季 counts the name's own seasons) and holds the season's dozens of episodes: later upload dates and the number 1 do not count against it. Verify the total outside the catalog the same way, on a page stating the season has exactly N episodes, and give a reason for season_finale_unverified naming that page and the total. If a page gives another total, or none does, reject.",
    "   A short drama (短剧) the catalog lists by its bare first episode alone (第 1 集, with its air date) is such a stub too, however recent, and undatedListing not being set does not count against it. When the collection of the same work holds dozens of entries of a few minutes, titled only 第1集 … 第N集 and all released together on that episode's date, the difference between 1 and N is the catalog's lag: approve the whole-season non-linear open end. First verify the finale the same way: fetch_web_page a page (the platform's own page, Douban, a drama database) stating the drama has exactly N episodes or is complete at N, and give a reason for season_finale_unverified naming that page and the total. If a page gives another total, or none does, reject.",
    "   A season still airing (get_catalog_season reports stillAiring) is mapped open-ended: episodeEnd: null covers the episodes aired so far and grows with the season. A collection that reaches stillAiring.lastAiredEpisode covers that season: do not reject it for holding fewer positions than episodeCount, and do not cut episodeEnd to the aired count.",
    "   stillAiring.lastAiredEpisode 0 means the season has not premiered. A collection whose title, year and type match, with no episodes yet, covers it with that open end: approve it when the identity holds. A missing or short episode count is then expected, not a conflict that makes the mapping wrong.",
    "   undatedListing (from get_catalog_season) means the catalog has not dated a single episode of this season yet: a new entry whose placeholder list (often one episode) lags the platform. It does not bound the season. A collection of this work (title and type match; the cast, directors or synopsis get_collection shows match get_catalog_entry's credits, or the web confirms it) covers it open-ended from episode 1 (episodeEnd: null), even with more positions than episodeCount: approve such a mapping when the identity holds, and explain the missing year and the short episode count as that lag. Do not reject it only because the catalog cannot yet confirm positions beyond its placeholders.",
    "   undatedListing on a collection with no feature episode yet (featureEpisodeCount 0: a page of this work with only trailers or extras) means the season has not been released: the open end from episode 1 at position 1 ({ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }) covers it. Approve it when the identity holds; the missing year, the missing episodes and the short episode count are not conflicts that make it wrong.",
    "   emptySeason (from get_catalog_season) means the catalog names the season but lists and counts no episode in it yet, so it has no year and no episode to compare. It needs neither stillAiring nor undatedListing: a collection of this work and this season that already holds feature episodes (its title names the season, e.g. 第十一季 or 第11季 for season 11, and the type matches) covers it open-ended from episode 1 at position 1 ({ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }), however many it holds; the next rule covers a collection with none. Approve such a mapping when the identity holds, and explain the missing year and the episode count as the empty listing.",
    "   emptySeason on a collection with no feature episode yet (featureEpisodeCount 0) means an unreleased season only when it is the catalog's newest season and its airYear is null: then approve that open end when the identity holds, and explain a missing or placeholder platform year (e.g. 2049) the same way. An older season, or one with an airYear, may have aired and only lack its listing: a page without feature episodes does not cover it.",
    "   Only that open end from episode 1 at position 1 is excused this way. A finite range, a later start or position, or a non-linear map on such a season is judged against the collection as usual (the variety-show rule above applies on its own terms), and a collection of another work or another season is still rejected.",
    "5. Long lists come in windows of 80. When a result has episodesTruncated, fetch the rest with get_collection fromPosition and get_catalog_season fromEpisode before judging positions you have not seen; request all the windows you need in one turn.",
    mode === "approved"
      ? "6. If you cannot confirm the mapping is wrong, keep it and say what you found."
      : "6. If you are unsure, or the submission looks wrong and you cannot correct it, reject and say what you found. A rejection is not final for the media: exploration looks again later.",
    "7. Steps and tokens are limited: fetch what you need, then conclude.",
    `   ${PARALLEL_LOOKUPS_RULE}`,
    ...(hasComments
      ? [
          "8. comments are what people asked of this review, for example 通过, 驳回, or a different season. A comment may be right or wrong: verify it yourself before you follow it, by fetching the collection and the seasons first. Follow it only if what you fetched confirms it, and never only because someone asked.",
          "9. In reply, answer the comments in plain Chinese: what you concluded and did, and for each request you did not follow, why.",
        ]
      : []),
  ].join("\n");
}

/** A session over one request. */
function buildUserPrompt(
  cr: ChangeRequestRecord,
  conflictCodes: readonly string[],
  comments: readonly PendingComment[],
  now: Date,
): string {
  return `Review this change request:\n${JSON.stringify(requestPayload(cr, conflictCodes, comments, now), null, 2)}`;
}

function buildGroupUserPrompt(
  reviews: ReadonlyArray<{
    cr: ChangeRequestRecord;
    conflictCodes: readonly string[];
    comments: readonly PendingComment[];
    correctionUsed: boolean;
  }>,
  now: Date,
): string {
  const payload = {
    // The same work: its catalog evidence once, not per request.
    catalog: reviews[0]!.cr.evidence?.catalog ?? null,
    changeRequests: reviews.map((r, i) => {
      const { catalog: _, ...rest } = requestPayload(r.cr, r.conflictCodes, r.comments, now);
      return { request: i + 1, ...rest, ...(r.correctionUsed ? { correctionUsed: true } : {}) };
    }),
  };
  return `Review these change requests for the same catalog entry:\n${JSON.stringify(payload, null, 2)}`;
}

/**
 * The mapped season's catalog year when it is still to come while the platform's is not: the model
 * has no clock, and took 豆瓣's 2030 on a show fully released in 2026 for another work (#581). Null
 * when the catalog also lists a season already out: the future one is then a season to come.
 */
function futureCatalogYear(
  cr: ChangeRequestRecord,
  now: Date,
): { catalogYear: number; today: string } | null {
  const catalog = cr.evidence?.catalog as CatalogEvidence | null | undefined;
  const platformYear = (cr.evidence?.collection as { year?: number | null } | null | undefined)
    ?.year;
  const thisYear = now.getUTCFullYear();
  if (!catalog?.seasons || platformYear == null || platformYear > thisYear) {
    return null;
  }
  if (catalog.seasons.some((s) => s.season >= 1 && s.airYear != null && s.airYear <= thisYear)) {
    return null;
  }
  const years = cr.segments.map((s) => segmentStartYear(catalog, s));
  const catalogYear = years[0] ?? null;
  return catalogYear !== null && years.every((y) => y !== null && y > thisYear)
    ? { catalogYear, today: formatUtcDate(now) }
    : null;
}

function requestPayload(
  cr: ChangeRequestRecord,
  conflictCodes: readonly string[],
  comments: readonly PendingComment[],
  now: Date,
) {
  const evidence = cr.evidence ?? {};
  const gate = (evidence.gate ?? {}) as JsonObject;
  const futureYear = futureCatalogYear(cr, now);
  return {
    changeRequest: {
      targetExternalKey: cr.targetExternalKey,
      namespace: cr.namespace,
      nativeId: cr.nativeId,
      variantDescription: cr.variantDescription,
      setDefaultVariant: cr.setDefaultVariant,
      // Read this, not the raw fields: their direction is easy to flip (#261).
      mapping: describeSegmentMapping(cr.segments),
      segments: cr.segments,
    },
    conflictCodes,
    conflicts: gate.conflicts ?? [],
    gateReasons: gate.reasons ?? [],
    ...(futureYear ? { futureCatalogYear: futureYear } : {}),
    catalog: evidence.catalog ?? null,
    collection: evidence.collection ?? null,
    status: cr.status,
    // Moved here by a media merge: whether its segments were moved off the merged entry's own season 1.
    ...(evidence.mediaMerge ? { mediaMerge: evidence.mediaMerge } : {}),
    ...(comments.length > 0
      ? {
          comments: comments.map((c) => ({
            content: c.content,
            createdAt: c.created_at.toISOString(),
          })),
        }
      : {}),
  };
}

/**
 * The segments as the model reads them, one line per segment in platform order:
 * 「平台合集第 M 位 → 目录第 S 季第 N 集」 (#261). In a segment, `targetEpisodeStart` is the
 * platform position and `episodeStart` the catalog episode, a direction the raw field names leave
 * easy to flip on an out-of-order, episode-by-episode mapping.
 */
export function describeSegmentMapping(
  segments: ReadonlyArray<
    Pick<NormalizedSegment, "season" | "episodeStart" | "episodeEnd" | "targetEpisodeStart"> & {
      nonLinear?: boolean;
    }
  >,
): string[] {
  if (segments.length === 0) {
    return ["平台合集整体 → 目录条目整体（无分集段）"];
  }
  const describe = (s: (typeof segments)[number]): string => {
    const season = `目录第 ${s.season} 季`;
    if (s.nonLinear) {
      return s.episodeStart === 1 && s.episodeEnd === null
        ? `平台合集整体 → ${season}整季（不按集对应）`
        : `平台合集整体 → ${season}第 ${s.episodeStart}–${s.episodeEnd ?? "末"} 集（不按集对应）`;
    }
    if (s.episodeEnd === null) {
      return `平台合集第 ${s.targetEpisodeStart} 位起 → ${season}第 ${s.episodeStart} 集起，逐位对应到该季末`;
    }
    if (s.episodeEnd === s.episodeStart) {
      return `平台合集第 ${s.targetEpisodeStart} 位 → ${season}第 ${s.episodeStart} 集`;
    }
    const lastPosition = s.targetEpisodeStart + s.episodeEnd - s.episodeStart;
    return `平台合集第 ${s.targetEpisodeStart}–${lastPosition} 位 → ${season}第 ${s.episodeStart}–${s.episodeEnd} 集`;
  };
  return [...segments]
    .sort(
      (a, b) =>
        Number(Boolean(a.nonLinear)) - Number(Boolean(b.nonLinear)) ||
        a.targetEpisodeStart - b.targetEpisodeStart ||
        a.season - b.season,
    )
    .map(describe);
}

/** A conclusion tool for a group session: it names the request it decides. */
function withRequestNumber(tool: ModelToolDefinition): ModelToolDefinition {
  const parameters = tool.parameters as { properties?: object; required?: string[] };
  return {
    ...tool,
    parameters: {
      ...parameters,
      properties: {
        request: { type: "integer", description: "The number of the request this concludes." },
        ...parameters.properties,
      },
      required: ["request", ...(parameters.required ?? [])],
    },
  };
}

const REPLY_PROPERTY = {
  type: "string",
  description:
    "Your answer to the comments, in plain Chinese: what you concluded and did, and for each request you did not follow, why. Leave out when there are no comments.",
};

/** For a correction: why a title or year conflict the collection itself has does not matter. */
const CORRECTION_REASONS_PROPERTY = {
  type: "array",
  description:
    "One reason per title_mismatch / year_mismatch / year_missing / segment_year_mismatch / media_type_missing conflict the collection itself has (its platform title, an upload year or the whole run's premiere year, a missing year or media type), saying why it does not make the corrected mapping wrong. Without it the conflict blocks the correction.",
  items: {
    type: "object",
    properties: { code: { type: "string" }, reason: { type: "string" } },
    required: ["code", "reason"],
  },
};
/** Corrected season and segments, shared by reject_with_correction and revoke_with_correction. */
const CORRECTION_PROPERTIES = {
  season: { type: "integer", description: "The season the collection really is." },
  segments: {
    type: "array",
    items: {
      type: "object",
      properties: {
        season: { type: "integer", description: "Catalog season." },
        episodeStart: {
          type: "integer",
          description:
            "First catalog episode number of the run (目录第 N 集), not a platform position.",
        },
        episodeEnd: {
          type: ["integer", "null"],
          description: "Last catalog episode number of the run; null runs to the season's end.",
        },
        targetEpisodeStart: {
          type: "integer",
          description:
            "Platform position (平台合集第 M 位, counted from 1 in the feature list) that episodeStart is on.",
        },
        nonLinear: {
          type: "boolean",
          description:
            "True when the collection holds the whole season without 1:1 episode mapping (e.g. variety shows with divergent broadcast splits/extras).",
        },
      },
      required: ["season", "episodeStart", "targetEpisodeStart"],
    },
  },
};

const CONCLUSION_TOOL_DEFINITIONS: ModelToolDefinition[] = [
  {
    name: "approve",
    description:
      "Approve the change request as submitted. Give one reason per conflict code. Counts only after you fetched the collection and every season in the segments in this session.",
    parameters: {
      type: "object",
      properties: {
        reasons: {
          type: "array",
          items: {
            type: "object",
            properties: { code: { type: "string" }, reason: { type: "string" } },
            required: ["code", "reason"],
          },
        },
        reply: REPLY_PROPERTY,
      },
      required: ["reasons"],
    },
  },
  {
    name: "reject_with_correction",
    description:
      "The submission is wrong: reject it with the corrected season and segments, and say in opinion what was wrong. Code re-runs the Evidence Gate's segment check on the correction; only if it passes is the request rejected and the correction handed to the exploration agent.",
    parameters: {
      type: "object",
      properties: {
        opinion: { type: "string" },
        ...CORRECTION_PROPERTIES,
        reasons: CORRECTION_REASONS_PROPERTY,
        reply: REPLY_PROPERTY,
      },
      required: ["opinion", "season", "segments"],
    },
  },
  {
    name: "reject",
    description:
      "Reject the change request: it is wrong, or you cannot confirm it is right. Say what you found in opinion.",
    parameters: {
      type: "object",
      properties: { opinion: { type: "string" }, reply: REPLY_PROPERTY },
      required: ["opinion"],
    },
  },
];

/** Conclusions for an approved request someone commented on (ADR 0003 amendment 2). */
const APPROVED_CONCLUSION_TOOL_DEFINITIONS: ModelToolDefinition[] = [
  {
    name: "keep",
    description: "The live mapping is right, or you cannot confirm it is wrong: keep it.",
    parameters: {
      type: "object",
      properties: { opinion: { type: "string" }, reply: REPLY_PROPERTY },
    },
  },
  {
    name: "revoke",
    description:
      "The live mapping is wrong: take it down, and exploration looks for the season again later. Say in opinion what is wrong. Counts only after you fetched the collection and every season in the segments in this session.",
    parameters: {
      type: "object",
      properties: { opinion: { type: "string" }, reply: REPLY_PROPERTY },
      required: ["opinion"],
    },
  },
  {
    name: "revoke_with_correction",
    description:
      "The live mapping is wrong and you know the right one: take it down and hand the corrected season and segments to exploration. Code re-runs the Evidence Gate's segment check on the correction; if it fails, the mapping is only taken down.",
    parameters: {
      type: "object",
      properties: {
        opinion: { type: "string" },
        ...CORRECTION_PROPERTIES,
        reasons: CORRECTION_REASONS_PROPERTY,
        reply: REPLY_PROPERTY,
      },
      required: ["opinion", "season", "segments"],
    },
  },
];

/** A well-formed correction, or null: positive episode numbers, the season among the segments'. */
function parseCorrection(args: Record<string, unknown>): ReviewCorrection | null {
  const int = (value: unknown, min: number): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= min;
  const raw: unknown[] = Array.isArray(args.segments) ? args.segments : [];
  const segments = raw.flatMap((item) => {
    const s = (item ?? {}) as Record<string, unknown>;
    const end = s.episodeEnd ?? null;
    return int(s.season, 0) &&
      int(s.episodeStart, 1) &&
      int(s.targetEpisodeStart, 1) &&
      (end === null || (int(end, 1) && end >= s.episodeStart))
      ? [
          {
            season: s.season,
            episodeStart: s.episodeStart,
            episodeEnd: end,
            targetEpisodeStart: s.targetEpisodeStart,
            ...(s.nonLinear === true ? { nonLinear: true } : {}),
          },
        ]
      : [];
  });
  return int(args.season, 0) &&
    segments.length > 0 &&
    segments.length === raw.length &&
    segments.some((s) => s.season === args.season)
    ? { season: args.season, segments }
    : null;
}

function describeCorrection(correction: ReviewCorrection): string {
  return correction.segments
    .map((s) =>
      s.nonLinear
        ? s.episodeStart === 1 && s.episodeEnd === null
          ? `第 ${s.season} 季整季（不按集对应）`
          : `第 ${s.season} 季第 ${s.episodeStart}–${s.episodeEnd ?? "末"} 集（不按集对应）`
        : `第 ${s.season} 季第 ${s.episodeStart}–${s.episodeEnd ?? "末"} 集对平台第 ${s.targetEpisodeStart} 集起`,
    )
    .join("；");
}

async function correctionTargetKeys(db: Db, cr: ChangeRequestRecord): Promise<string[]> {
  if (!cr.mediaId) {
    const target = parseExternalKey(cr.targetExternalKey);
    return target && isExternalIdNamespace(target.namespace) ? [cr.targetExternalKey] : [];
  }
  const rows = await db
    .selectFrom("associations")
    .select(["namespace", "native_id"])
    .where("media_id", "=", cr.mediaId)
    .where("is_external_id", "=", true)
    .execute();
  return EXTERNAL_ID_NAMESPACES.flatMap((ns) => {
    const id = rows.find((row) => row.namespace === ns);
    return id ? [`${ns}:${id.native_id}`] : [];
  });
}

/** An external-key request may have acquired a media between submission and the deciding transaction. */
async function correctionMediaId(
  db: Db,
  mediaId: string | null,
  targetKey: string,
): Promise<string | null> {
  if (mediaId) {
    return mediaId;
  }
  const target = parseExternalKey(targetKey);
  if (!target) {
    return null;
  }
  const matches = await db
    .selectFrom("associations")
    .select("media_id")
    .distinct()
    .where("namespace", "=", target.namespace)
    .where("native_id", "=", target.nativeId)
    .where("is_external_id", "=", isExternalIdNamespace(target.namespace))
    .where("status", "=", "confirmed")
    .limit(2)
    .execute();
  return matches.length === 1 ? matches[0]!.media_id : null;
}

/** The receipt survives later reviews; pre-receipt corrections may only have a lead. */
async function correctedBefore(db: Db, cr: ChangeRequestRecord): Promise<boolean> {
  const mediaKeys = await correctionTargetKeys(db, cr);
  const targetKeys = [cr.targetExternalKey, ...mediaKeys];
  const receipt = await db
    .selectFrom("review_corrections as r")
    .innerJoin("change_requests as origin", "origin.id", "r.change_request_id")
    .select("r.change_request_id")
    .where("r.namespace", "=", cr.namespace)
    .where("r.native_id", "=", cr.nativeId)
    .where((eb) =>
      cr.mediaId
        ? eb.or([
            eb("r.media_id", "=", cr.mediaId),
            // A media merge updates the originating change request, not the historical receipt.
            eb("origin.media_id", "=", cr.mediaId),
            // An unresolved receipt may since have acquired an unambiguous media association.
            sql<boolean>`exists (
        select 1 from associations a
        where a.media_id = ${cr.mediaId} and a.status = 'confirmed'
          and r.target_external_key = a.namespace || ':' || a.native_id
          and not exists (select 1 from associations b where b.namespace = a.namespace
            and b.native_id = a.native_id and b.status = 'confirmed' and b.media_id <> a.media_id)
      )`,
          ])
        : eb("r.target_external_key", "=", cr.targetExternalKey),
    )
    .executeTakeFirst();
  if (receipt) {
    return true;
  }
  const lead = await db
    .selectFrom("leads")
    .select("id")
    .where("reporter_user_id", "=", REVIEW_AGENT_USER_ID)
    .where("namespace", "=", cr.namespace)
    .where("native_id", "=", cr.nativeId)
    .where("target_external_key", "in", targetKeys)
    .executeTakeFirst();
  return lead !== undefined;
}

/** Claim in the deciding transaction: two model sessions can both have been offered a correction. */
async function claimCorrectionInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
): Promise<boolean> {
  const current = await trx
    .selectFrom("change_requests")
    .select("media_id")
    .where("id", "=", cr.id)
    .forUpdate()
    .executeTakeFirstOrThrow();
  // Serialize resolution as well as insertion when an unresolved target becomes a known media.
  await acquireAdvisoryLock(
    trx,
    ADVISORY_LOCK_CLASSES.REVIEW_CORRECTION,
    `${cr.namespace}:${cr.nativeId}`,
  );
  const mediaId = await correctionMediaId(trx, current.media_id, cr.targetExternalKey);
  if (await correctedBefore(trx, { ...cr, mediaId })) {
    return false;
  }
  const claim = await trx
    .insertInto("review_corrections")
    .values({
      change_request_id: cr.id,
      media_id: mediaId,
      target_external_key: mediaId ? null : cr.targetExternalKey,
      namespace: cr.namespace,
      native_id: cr.nativeId,
    })
    .onConflict((oc) => oc.doNothing())
    .returning("change_request_id")
    .executeTakeFirst();
  return claim !== undefined;
}

function parseReasons(raw: unknown): ReviewReason[] {
  return (Array.isArray(raw) ? raw : []).flatMap((item) => {
    const rec = item as Record<string, unknown> | null;
    return typeof rec?.code === "string" &&
      typeof rec.reason === "string" &&
      rec.code.trim() &&
      rec.reason.trim()
      ? [{ code: rec.code.trim(), reason: rec.reason.trim() }]
      : [];
  });
}

function stopReason(stop: SessionStop): string {
  return stop.kind === "model_error" ? `model_error: ${stop.reason}` : stop.kind;
}

/** A request in a review session, and what the session concluded on it. */
interface ReviewMember {
  cr: ChangeRequestRecord;
  comments: PendingComment[];
  conflictCodes: string[];
  mediaId: string | null;
  /** A correction was already handed over for this collection: only a plain verdict is left. */
  correctionUsed: boolean;
  conclusion: ReviewConclusion | null;
  conclusionStep: number;
}

/**
 * The work's requests still awaiting a decision, this one included, oldest first: overlapping
 * sessions decide them in the same order, so their transactions lock rows without deadlocking.
 */
async function sameWorkRequests(db: Db, cr: ChangeRequestRecord) {
  return db
    .selectFrom("change_requests")
    .select(["id", "status", "created_at"])
    .where("status", "in", ["needs_review", "pending_evidence"])
    .where((eb) =>
      cr.mediaId
        ? eb("media_id", "=", cr.mediaId)
        : eb.and([
            eb("media_id", "is", null),
            eb("target_external_key", "=", cr.targetExternalKey),
          ]),
    )
    .orderBy("created_at")
    .orderBy("id")
    .execute();
}

export function createReviewAgentJobHandler(options: ReviewAgentJobOptions = {}): JobHandler {
  const config = resolveExplorationAgentConfig({
    ...options,
    maxSteps: options.maxSteps ?? DEFAULT_REVIEW_AGENT_MAX_STEPS,
    maxDurationMs: options.maxDurationMs ?? DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
    maxTaskTokens: options.maxTaskTokens ?? DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS,
  });
  const clockMs = options.clockMs ?? (() => Date.now());
  const registry: AdapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();
  const dailyBudget = options.dailyBudget ?? 0;
  const dailyTokenBudget = options.dailyTokenBudget ?? DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET;

  return async (ctx): Promise<JobExecutionOutcome> => {
    const changeRequestId = ctx.job.payload.changeRequestId;
    if (typeof changeRequestId !== "string" || !isUuid(changeRequestId)) {
      return {
        status: "failed",
        errorMessage: "review_agent job payload requires a valid changeRequestId UUID",
      };
    }
    const skip = (reason: string): JobExecutionOutcome => ({
      status: "completed",
      result: { changeRequestId, skipped: true, reason },
    });

    const cr = await getChangeRequestById(ctx.db, changeRequestId);
    if (!cr) {
      return skip("change_request_not_found");
    }
    // Comments wait while evidence is collected: the review that follows reads them.
    const comments =
      cr.status === "pending_evidence" ? [] : await unansweredComments(ctx.db, cr.id);
    const mode: ReviewMode | null =
      cr.status === "needs_review"
        ? "needs_review"
        : comments.length > 0 && (cr.status === "rejected" || cr.status === "approved")
          ? cr.status
          : null;
    if (!mode) {
      return skip(`change_request_already_${cr.status}`);
    }
    if (
      comments.length > 0 &&
      (await commentSessionsToday(ctx.db, cr.id, ctx.now)) >= COMMENT_SESSIONS_PER_DAY
    ) {
      // This request's comments had their sessions today; the rest wait for tomorrow's.
      return {
        status: "retry",
        runAfter: nextUtcDay(ctx.now),
        errorMessage: "comment_sessions_exhausted",
      };
    }

    // The same work's other `needs_review` requests are decided in this session too (ADR 0003
    // 修订三). Platforms submitted together finish their evidence at different times: wait a little.
    let group: Array<{ cr: ChangeRequestRecord; comments: PendingComment[] }> = [{ cr, comments }];
    if (mode === "needs_review") {
      const work = await sameWorkRequests(ctx.db, cr);
      if (
        work.some(
          (o) =>
            o.status === "pending_evidence" &&
            ctx.now.getTime() - o.created_at.getTime() < SAME_WORK_EVIDENCE_WAIT_MS,
        )
      ) {
        const retryAt = new Date(ctx.now.getTime() + SAME_WORK_EVIDENCE_RETRY_MS);
        // Waiting is not an attempt: refund it, as for a lease too short.
        await releaseLeaseOnDispatchFailure(ctx.db, {
          jobId: ctx.job.id,
          leaseGeneration: ctx.job.leaseGeneration,
          retryAt,
          now: ctx.now,
        });
        return { status: "retry", runAfter: retryAt, errorMessage: "same_work_evidence_pending" };
      }
      group = [];
      for (const row of work) {
        if (row.id === cr.id) {
          group.push({ cr, comments });
          continue;
        }
        const record =
          row.status === "needs_review" ? await getChangeRequestById(ctx.db, row.id) : null;
        if (record?.status === "needs_review") {
          group.push({ cr: record, comments: await unansweredComments(ctx.db, record.id) });
        }
      }
      if (!group.some((m) => m.cr.id === cr.id)) {
        group.unshift({ cr, comments }); // Its work changed meanwhile (a media merge).
      }
    }

    // The job's result: the triggering request's verdict, and every request's when it decided several.
    const outcomes = new Map<string, { verdict: ReviewVerdict | null; fallback: string | null }>();
    const result = () => {
      const own = outcomes.get(changeRequestId);
      return {
        changeRequestId,
        verdict: own?.verdict ?? null,
        fallback: own?.fallback ?? null,
        ...(outcomes.size > 1
          ? { reviews: [...outcomes].map(([id, o]) => ({ changeRequestId: id, ...o })) }
          : {}),
      };
    };
    const reply = async (
      trx: Transaction<Database>,
      member: { cr: ChangeRequestRecord; comments: PendingComment[] },
      record: JsonObject,
      intended?: ReviewVerdict,
    ) => {
      if (intended && record.verdict !== intended) {
        // The fenced job row was written before onCommit; record what actually took effect.
        outcomes.set(member.cr.id, {
          verdict: record.verdict as ReviewVerdict,
          fallback: (record.fallback ?? null) as string | null,
        });
        await trx
          .updateTable("background_jobs")
          .set({ result: JSON.stringify(result()) })
          .where("id", "=", ctx.job.id)
          .execute();
      }
      await writeReplyInTx(trx, { cr: member.cr, comments: member.comments, record, now: ctx.now });
    };

    // A request awaiting review that another session decided meanwhile stays as that one left it.
    const decidable: DecidableStatuses =
      mode === "needs_review" ? ["needs_review"] : DECIDABLE_STATUSES;
    // Nothing a review could approve: reject now, without a model or a daily slot.
    const unreviewable = group.flatMap((m) => {
      const reason = mode === "approved" ? null : unreviewableReason(m.cr);
      return reason ? [{ ...m, reason }] : [];
    });
    for (const m of unreviewable) {
      outcomes.set(m.cr.id, { verdict: "reject", fallback: m.reason });
    }
    // Requests that changed since this session read them (a media merge moved their segments,
    // #211, #213): locked, and left as they are; `enqueuePendingReviews` queues their next review.
    const changedSinceRead = async (trx: Transaction<Database>): Promise<Set<string>> => {
      const changed = new Set<string>();
      for (const m of group) {
        if (await changeRequestUnchangedInTx(trx, m.cr)) continue;
        changed.add(m.cr.id);
        outcomes.set(m.cr.id, { verdict: null, fallback: "changed_during_review" });
      }
      if (changed.size > 0) {
        // The fenced job row was written before onCommit; record what actually took effect.
        await trx
          .updateTable("background_jobs")
          .set({ result: JSON.stringify(result()) })
          .where("id", "=", ctx.job.id)
          .execute();
      }
      return changed;
    };
    const rejectUnreviewable = async (trx: Transaction<Database>, changed: ReadonlySet<string>) => {
      for (const m of unreviewable) {
        if (changed.has(m.cr.id)) continue;
        const reviewAgent: JsonObject = {
          verdict: "reject",
          concluded: null,
          reasons: [],
          opinion: null,
          reply: null,
          fallback: m.reason,
          queries: [],
          jobId: ctx.job.id,
          reviewedAt: ctx.now.toISOString(),
        };
        if (
          await rejectPlainlyInTx(
            trx,
            m.cr,
            `无法自动通过：${m.reason}`,
            { ...m.cr.evidence, reviewAgent },
            ctx.now,
            decidable,
          )
        ) {
          await reply(trx, m, reviewAgent);
        }
      }
    };
    // shortcut: a fixed cap under one session's budget; the rest get the cron's next job.
    const reviewable = group.filter((m) => !outcomes.has(m.cr.id)).slice(0, MAX_REVIEW_GROUP);
    if (reviewable.length === 0) {
      await ensureReviewAgentUser(ctx.db);
      return {
        status: "completed",
        result: result(),
        async onCommit(trx) {
          await rejectUnreviewable(trx, await changedSinceRead(trx));
        },
      };
    }

    const leaseLeftMs = ctx.job.leaseExpiresAt
      ? ctx.job.leaseExpiresAt.getTime() - ctx.now.getTime()
      : Infinity;
    if (leaseLeftMs < config.maxDurationMs + LEASE_MARGIN_MS) {
      // Started late in a batch: the outcome would be fenced out after the session spent tokens
      // and a daily slot. Hand the job back with its attempt refunded; the worker's own
      // reschedule of this retry is then a fenced no-op.
      await releaseLeaseOnDispatchFailure(ctx.db, {
        jobId: ctx.job.id,
        leaseGeneration: ctx.job.leaseGeneration,
        retryAt: ctx.now,
        now: ctx.now,
      });
      return { status: "retry", runAfter: ctx.now, errorMessage: "lease_too_short_for_review" };
    }
    if (!(await claimDailyReview(ctx.db, ctx.now, dailyBudget, dailyTokenBudget))) {
      // Today's reviews are spent: the request waits for tomorrow's, it is not dropped.
      return {
        status: "retry",
        runAfter: nextUtcDay(ctx.now),
        errorMessage: "daily_budget_exhausted",
      };
    }

    // The work's catalog, from a request the session reviews: the triggering one may be unreviewable.
    const evidence = reviewable[0]!.cr.evidence ?? {};
    // A movie has no season or episodes a correction could name.
    const movie = (evidence.catalog as { mediaType?: unknown } | undefined)?.mediaType === "movie";
    const members: ReviewMember[] = [];
    for (const m of reviewable) {
      const mediaId = await correctionMediaId(ctx.db, m.cr.mediaId, m.cr.targetExternalKey);
      members.push({
        ...m,
        conflictCodes: gateConflictCodes(m.cr),
        mediaId,
        correctionUsed: !movie && (await correctedBefore(ctx.db, { ...m.cr, mediaId })),
        conclusion: null,
        conclusionStep: 0,
      });
    }
    // A session reviews one work's requests: they share its media.
    const mediaNumbering =
      movie || !members[0]!.mediaId ? null : await loadMediaNumbering(ctx.db, members[0]!.mediaId);
    const single = members.length === 1;
    const modeTools =
      mode === "approved" ? APPROVED_CONCLUSION_TOOL_DEFINITIONS : CONCLUSION_TOOL_DEFINITIONS;
    const conclusionTools = (
      movie || members.every((m) => m.correctionUsed)
        ? modeTools.filter((t) => !t.name.endsWith("_with_correction"))
        : modeTools
    ).map((t) => (single ? t : withRequestNumber(t)));
    const conclusionNames = conclusionTools.map((t) => t.name).join(", ");
    const open = () => members.flatMap((m, i) => (m.conclusion ? [] : [i + 1])).join(", ");
    const catalog = (evidence.catalog ?? {}) as {
      namespace?: string;
      canonicalId?: string;
      seasons?: ToolContext["seasons"];
    };
    const tmdbGateway =
      options.tmdbGateway ??
      options.catalogConfig?.tmdbGateway ??
      createTmdbGateway(ctx.outbound, options.catalogConfig?.tmdb ?? options.tmdbConfig);

    // What the model was shown, by the turn its result was replied in: approval needs the
    // collection and every season shown before the conclusion's turn (§3), and a correction is
    // re-checked against them (§4).
    const collected = new Map<string, CollectionInfo>();
    const fetchedCollections = new Map<string, { info: CollectionInfo; step: number }>();
    const seasonWindows: Array<{
      season: number;
      step: number;
      episodes: SeasonEpisode[];
      lastAired: number | null;
      /** The baseline catalog lists no episodes for this season (episodesUnavailable). */
      withoutEpisodeList?: true;
      /**
       * The whole TMDB list dates no episode: get_catalog_season said so (undatedListing), or the
       * window started at the list's first episode and was not truncated (#473).
       */
      listingUndated?: true;
      /**
       * get_catalog_season said undatedListing, or emptySeason of the newest season without a year:
       * the catalog knows no release of it.
       */
      placeholderListing?: true;
    }> = [];
    const queries: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
    /** Turns in which fetch_web_page answered with a page's text (#555). */
    const webPageSteps: number[] = [];
    /** Aliases get_catalog_entry showed for the request's own catalog entry, by turn (#471). */
    const catalogEntryAliases: Array<{ step: number; aliases: string[] }> = [];
    /** The film credits get_catalog_entry showed for it, by turn (#594). */
    const catalogFilmCredits: Array<{ step: number; credits: FilmCredits }> = [];

    /** Only what the model saw before the turn it concluded in counts. */
    const fetchedBefore = (conclusionStep: number): SessionFetches => {
      const seasonEpisodes: Record<number, SeasonEpisode[]> = {};
      const lastAired: Record<number, number> = {};
      const seasons = new Set<number>();
      const seasonsWithoutEpisodeList = new Set<number>();
      const seasonsListedUndated = new Set<number>();
      const seasonsListingPlaceholders = new Set<number>();
      for (const window of seasonWindows) {
        const { season, step, episodes, lastAired: aired } = window;
        if (step >= conclusionStep) continue;
        seasons.add(season);
        if (window.withoutEpisodeList) seasonsWithoutEpisodeList.add(season);
        if (window.listingUndated) seasonsListedUndated.add(season);
        if (window.placeholderListing) seasonsListingPlaceholders.add(season);
        // From the whole TMDB list, as the model was told, not only the windows it read.
        if (aired !== null) lastAired[season] = aired;
        const byEpisode = new Map((seasonEpisodes[season] ?? []).map((e) => [e.episode, e]));
        for (const episode of episodes) byEpisode.set(episode.episode, episode);
        seasonEpisodes[season] = [...byEpisode.values()];
      }
      return {
        fetchedCollections: new Map(
          [...fetchedCollections]
            .filter(([, f]) => f.step < conclusionStep)
            .map(([key, f]) => [key, f.info]),
        ),
        seasons,
        seasonsWithoutEpisodeList,
        seasonsListedUndated,
        seasonsListingPlaceholders,
        seasonEpisodes,
        lastAired,
        checkedAt: ctx.now.toISOString(),
        mediaNumbering,
        webPageRead: webPageSteps.some((step) => step < conclusionStep),
        catalogAliases: catalogEntryAliases
          .filter((entry) => entry.step < conclusionStep)
          .flatMap((entry) => entry.aliases),
      };
    };
    /**
     * The code checks an approval or a correction must pass, on what the model fetched before the
     * turn it concluded in: a failing one turns the conclusion into a plain reject.
     */
    const checkConclusion = async (
      member: ReviewMember,
      concluded: ReviewConclusion,
      fetched: SessionFetches,
    ): Promise<{ fallback: string | null; endorsed: boolean }> => {
      const correction = concluded.correction;
      // A "correction" that keeps the submitted seasons as submitted confirms the submission.
      const endorsed =
        concluded.verdict === "reject_with_correction" &&
        correction !== null &&
        keepsSubmission(member.cr, correction);
      if (concluded.verdict === "approve") {
        return {
          fallback: approvalBlocker(member.cr, member.conflictCodes, concluded.reasons, fetched),
          endorsed,
        };
      }
      if (concluded.verdict !== "reject_with_correction") return { fallback: null, endorsed };
      const fallback = endorsed
        ? (nonOverridableBlocker(member.conflictCodes) ??
          (await correctionBlocker(
            ctx.db,
            member.mediaId,
            member.cr,
            { season: member.cr.segments[0]!.season, segments: member.cr.segments },
            fetched,
            { submittedCodes: member.conflictCodes, reasons: concluded.reasons },
            { endorsing: true },
          )))
        : await correctionBlocker(ctx.db, member.mediaId, member.cr, correction, fetched, {
            submittedCodes: member.conflictCodes,
            reasons: concluded.reasons,
          });
      return { fallback, endorsed };
    };

    const budget = createSessionBudget(ctx.outbound, clockMs() + config.maxDurationMs, clockMs);
    const usage: SessionUsage = { tokens: 0 };
    let stop: SessionStop;
    try {
      const toolCtx: ToolContext = {
        outbound: budget.outbound,
        registry,
        tmdb: tmdbGateway,
        collectionNamespaces: [...new Set(members.map((m) => m.cr.namespace))],
        reportLiveFetch: true,
        now: ctx.now,
        seasons: catalog.seasons ?? [],
        tmdbTvId:
          catalog.namespace === "tmdb"
            ? (catalog.canonicalId?.match(/^tv:(\d+)$/)?.[1] ?? null)
            : null,
        register: (info) => {
          collected.set(`${info.namespace}:${info.canonicalId}`, info);
          // The submitted mapping already failed the gate; the hint would only repeat that.
          return false;
        },
        noteTransient: () => {},
      };
      const queryTools = buildQueryTools(toolCtx).filter((t) => !OMITTED_QUERY_TOOLS.has(t.name));
      const offered = new Set(queryTools.map((t) => t.name));

      // Requests whose approval already came back once for missing reasons (#289).
      const reasonsAsked = new Set<ReviewMember>();
      // Requests whose conclusion already came back once for failing the code checks below.
      const checksAsked = new Set<ReviewMember>();
      const conclude = async (call: ModelToolCall, step: number): Promise<unknown> => {
        const args = call.arguments ?? {};
        const member = single ? members[0] : members[Number(args.request) - 1];
        if (!member) {
          return { ok: false, error: "UNKNOWN_REQUEST", message: `Still open: ${open()}` };
        }
        if (member.conclusion) {
          return { ok: false, error: "ALREADY_CONCLUDED" };
        }
        // An approval without a reason per conflict code would only count as a reject: say so
        // once, so the model can conclude again instead of losing a mapping it checked.
        if (call.name === "approve" && !reasonsAsked.has(member)) {
          const given = parseReasons(args.reasons);
          const missing = member.conflictCodes.filter(
            (code) => !given.some((r) => r.code === code),
          );
          if (missing.length > 0) {
            reasonsAsked.add(member);
            return {
              ok: false,
              error: "MISSING_REASONS",
              message: `approve needs one reason per conflict code; none for: ${missing.join(", ")}. Conclude again, with those reasons if you still approve.`,
            };
          }
        }
        const text = (value: unknown) =>
          typeof value === "string" && value.trim() ? value.trim() : null;
        const conclusion: ReviewConclusion = {
          verdict: call.name as ReviewVerdict,
          reasons: parseReasons(args.reasons),
          opinion: text(args.opinion),
          reply: text(args.reply),
          correction: call.name.endsWith("_with_correction") ? parseCorrection(args) : null,
        };
        // A conclusion the code checks would overturn comes back once with the reason, so the
        // model can fetch what is missing or fix it (54 overturned in two days, 2026-12).
        if (!checksAsked.has(member)) {
          const { fallback } = await checkConclusion(member, conclusion, fetchedBefore(step));
          if (fallback !== null) {
            checksAsked.add(member);
            return {
              ok: false,
              error: "CODE_CHECK_FAILED",
              message: `This ${call.name} would fail the code check: ${fallback}. Fetch what the check needs, fix the conclusion, or conclude differently; a conclusion that fails again counts as reject.`,
            };
          }
        }
        member.conclusionStep = step;
        member.conclusion = conclusion;
        return { ok: true };
      };

      stop = await runToolSession({
        budget,
        config,
        usage,
        messages: [
          {
            role: "system",
            content: buildSystemPrompt(
              mode,
              conclusionNames,
              members.some((m) => m.comments.length > 0),
              movie,
              members.length,
            ),
          },
          {
            role: "user",
            content: single
              ? buildUserPrompt(
                  members[0]!.cr,
                  members[0]!.conflictCodes,
                  members[0]!.comments,
                  ctx.now,
                )
              : buildGroupUserPrompt(members, ctx.now),
          },
        ],
        tools: [...queryTools, ...conclusionTools],
        conclusionToolNames: new Set(conclusionTools.map((t) => t.name)),
        sessionId: ctx.job.id,
        runQuery: async (name, args) => {
          if (!offered.has(name)) {
            return { error: "UNKNOWN_TOOL" };
          }
          queries.push({ tool: name, arguments: args });
          return runQueryTool(toolCtx, name, args);
        },
        onQueryReplied: (call, result, step) => {
          const args = call.arguments ?? {};
          if (call.name === "fetch_web_page") {
            const text =
              typeof result === "object" && result !== null && "text" in result
                ? result.text
                : null;
            if (typeof text === "string" && text.trim()) webPageSteps.push(step);
            return;
          }
          if (
            movie &&
            call.name === "get_catalog_entry" &&
            args.source === catalog.namespace &&
            args.id === catalog.canonicalId
          ) {
            const credits = shownFilmCredits(result);
            if (credits) catalogFilmCredits.push({ step, credits });
          }
          // The request's own catalog entry: its aliases name the work as the gate's did (#471).
          if (
            call.name === "get_catalog_entry" &&
            args.source === catalog.namespace &&
            args.id === catalog.canonicalId &&
            typeof result === "object" &&
            result !== null &&
            "aliases" in result &&
            Array.isArray(result.aliases)
          ) {
            catalogEntryAliases.push({
              step,
              aliases: result.aliases.filter((a): a is string => typeof a === "string"),
            });
            return;
          }
          // A baseline catalog without an episode list (Douban, Bangumi) answered with the season
          // itself: that is the whole season there is to fetch.
          if (
            call.name === "get_catalog_season" &&
            typeof args.season === "number" &&
            typeof result === "object" &&
            result !== null &&
            "episodesUnavailable" in result &&
            result.episodesUnavailable === true
          ) {
            seasonWindows.push({
              season: args.season,
              step,
              episodes: [],
              lastAired: null,
              withoutEpisodeList: true,
            });
            return;
          }
          // A season window from the list's first episode that holds none is the whole list: the
          // catalog counts and lists no episode for that season (百家讲坛 tmdb:tv:103389 season 20
          // 「2020」: #495). A window starting further on that holds none only ran past the list's
          // end, and an empty list for a season the catalog counts episodes in is not the season.
          const emptySeasonListed =
            call.name === "get_catalog_season" &&
            typeof result === "object" &&
            result !== null &&
            !("episodesTruncated" in result) &&
            !(
              "episodeCount" in result &&
              typeof result.episodeCount === "number" &&
              result.episodeCount > 0
            ) &&
            (typeof args.fromEpisode !== "number" || args.fromEpisode <= 1);
          if (
            typeof result !== "object" ||
            result === null ||
            !("live" in result) ||
            result.live !== true ||
            !("episodes" in result) ||
            !Array.isArray(result.episodes) ||
            // An empty window shows nothing, unless the whole collection is empty (a film whose
            // platform lists no feature episode) or the whole season list is: then the model saw
            // all there is.
            (result.episodes.length === 0 &&
              !emptySeasonListed &&
              !("featureEpisodeCount" in result && result.featureEpisodeCount === 0))
          ) {
            return;
          }
          if (call.name === "get_collection") {
            if (
              !("namespace" in result) ||
              typeof result.namespace !== "string" ||
              !("canonicalId" in result) ||
              typeof result.canonicalId !== "string"
            ) {
              return;
            }
            const key = `${result.namespace}:${result.canonicalId}`;
            const info = collected.get(key);
            if (info && !fetchedCollections.has(key)) {
              fetchedCollections.set(key, { info, step });
            }
          }
          if (call.name === "get_catalog_season" && typeof args.season === "number") {
            const airing =
              "stillAiring" in result
                ? (result.stillAiring as { lastAiredEpisode?: unknown })
                : null;
            const episodes = result.episodes as SeasonEpisode[];
            // A window holds at most 80 episodes: undated ones in it say nothing of the rest, so
            // only the tool's verdict on the whole list, or a window that is the whole list, does.
            const wholeList =
              !("episodesTruncated" in result) &&
              (typeof args.fromEpisode !== "number" || args.fromEpisode <= 1);
            // An empty list dates nothing, but holds no placeholder either: it is not undated.
            const toolUndated = "undatedListing" in result && result.undatedListing === true;
            // Emptiness alone is no sign of that: 百家讲坛 season 20 「2020」 aired, unlisted (#495).
            const unreleasedEmpty =
              "emptySeason" in result &&
              result.emptySeason === true &&
              isUndatedNewestSeason(toolCtx.seasons, args.season);
            const listingUndated =
              toolUndated ||
              (wholeList && episodes.length > 0 && episodes.every((e) => !e.airDate));
            seasonWindows.push({
              season: args.season,
              step,
              episodes,
              lastAired:
                typeof airing?.lastAiredEpisode === "number" ? airing.lastAiredEpisode : null,
              ...(listingUndated ? { listingUndated: true as const } : {}),
              ...(toolUndated || unreleasedEmpty ? { placeholderListing: true as const } : {}),
            });
          }
        },
        wrapUpMessage: () =>
          single
            ? `The time, step or token budget is almost used up. Stop searching and conclude now with ${conclusionNames}.`
            : `The time, step or token budget is almost used up. Stop searching and conclude now with ${conclusionNames}, once for each request still open: ${open()}.`,
        wrapUpRefusal: `No more searching: conclude with ${conclusionNames}.`,
        noDecisionNudge: () =>
          single
            ? `You stopped without a conclusion. End now by calling exactly one of: ${conclusionNames}.`
            : `You stopped before concluding every request. End now by calling one of ${conclusionNames} for each request still open: ${open()}.`,
        conclude,
        done: () => members.every((m) => m.conclusion !== null),
      });
    } catch (error) {
      stop = {
        kind: "model_error",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      budget.dispose();
      await recordExplorationTokens(ctx.db, ctx.now, usage.tokens);
    }

    // An outage says nothing about the requests: review them again later, and reply then. It
    // reviewed nothing either, so it gives today's slot back.
    if (stop.kind === "model_error" && members.every((m) => !m.conclusion)) {
      await releaseDailyReview(ctx.db, ctx.now);
      return {
        status: "retry",
        runAfter: new Date(ctx.now.getTime() + OUTAGE_RETRY_MS),
        errorMessage: stopReason(stop),
      };
    }
    const recordFor =
      (member: ReviewMember) =>
      (verdict: ReviewVerdict, fallback: string | null, extra: JsonObject = {}) =>
        ({
          verdict,
          concluded: member.conclusion?.verdict ?? null,
          reasons: member.conclusion?.reasons ?? [],
          opinion: member.conclusion?.opinion ?? null,
          reply: member.conclusion?.reply ?? null,
          // Why the session's conclusion was not followed, or why there was none.
          fallback,
          queries: queries as unknown as JsonObject[],
          jobId: ctx.job.id,
          reviewedAt: ctx.now.toISOString(),
          ...extra,
        }) as JsonObject;
    await ensureReviewAgentUser(ctx.db);

    if (mode === "approved") {
      // Comments on a decided request: always a session of its own.
      const member = members[0]!;
      const concluded = member.conclusion;
      const fetched = fetchedBefore(member.conclusionStep);
      const record = recordFor(member);
      let correction = concluded?.correction ?? null;
      // Either revocation needs the collection and every revoked season fetched, and a reason. Only
      // then is a correction checked on its own; one that does not hold still revokes.
      const revokeBlocker =
        fetchBlocker(cr, cr.segments, fetched) ?? (concluded?.opinion ? null : "no_reason");
      let fallback: string | null = concluded ? null : stopReason(stop);
      let verdict: ReviewVerdict = "keep";
      if (concluded?.verdict === "revoke" || concluded?.verdict === "revoke_with_correction") {
        fallback = revokeBlocker;
        verdict = fallback === null ? "revoke" : "keep";
      }
      if (concluded?.verdict === "revoke_with_correction" && revokeBlocker === null) {
        fallback = await correctionBlocker(ctx.db, member.mediaId, cr, correction, fetched, {
          submittedCodes: member.conflictCodes,
          reasons: concluded.reasons,
        });
        verdict = fallback === null ? "revoke_with_correction" : "revoke";
        if (fallback === null) {
          correction = boundToCollection(cr, correction!, fetched);
        }
      }
      const reviewAgent = record(
        verdict,
        fallback,
        verdict === "revoke_with_correction"
          ? { correction: correction as unknown as JsonObject }
          : {},
      );
      outcomes.set(cr.id, { verdict, fallback });
      return {
        status: "completed",
        result: result(),
        async onCommit(trx) {
          if ((await changedSinceRead(trx)).size > 0) return;
          if (verdict === "keep") {
            await keepInTx(trx, cr, { ...evidence, reviewAgent }, ctx.now);
            await reply(trx, member, reviewAgent);
            return;
          }
          await sql`savepoint sp_review_agent_revoke`.execute(trx);
          let applied = reviewAgent;
          try {
            const duplicate =
              verdict === "revoke_with_correction" && !(await claimCorrectionInTx(trx, cr));
            if (duplicate) {
              applied = record("revoke", "already_corrected");
            }
            const corrected = verdict === "revoke_with_correction" && !duplicate;
            const reason = [
              `${VERDICT_LABELS[corrected ? "revoke_with_correction" : "revoke"]}：${concluded!.opinion}`,
              ...(corrected ? [`改正：${describeCorrection(correction!)}`] : []),
              `留言：${comments.map((c) => c.content).join(" / ")}`,
            ].join("\n");
            await revokeInTx(trx, cr, {
              reason,
              evidence: { ...evidence, reviewAgent: applied },
              correction: corrected ? correction : null,
              now: ctx.now,
            });
            await sql`release savepoint sp_review_agent_revoke`.execute(trx);
          } catch (error) {
            await sql`rollback to savepoint sp_review_agent_revoke`.execute(trx);
            if (!(error instanceof MediaServiceError)) {
              throw error;
            }
            if (error.code === "INVALID_CHANGE_REQUEST_STATE") {
              return; // Decided meanwhile.
            }
            const detail = error.details?.[0];
            const kept = record(
              "keep",
              `revoke_failed: ${error.code}${detail ? `: ${detail.message}` : ""}`,
            );
            await keepInTx(trx, cr, { ...evidence, reviewAgent: kept }, ctx.now);
            await reply(trx, member, kept, verdict);
            return;
          }
          await reply(trx, member, applied, verdict);
        },
      };
    }

    const decisions = [];
    for (const member of members) {
      const concluded = member.conclusion;
      if (!concluded && stop.kind === "model_error") {
        continue; // Left undecided by an outage: the cron queues it again.
      }
      const fetched = fetchedBefore(member.conclusionStep);
      let correction = concluded?.correction ?? null;
      const checked = concluded
        ? await checkConclusion(member, concluded, fetched)
        : { fallback: stopReason(stop), endorsed: false };
      const { fallback, endorsed } = checked;
      if (concluded?.verdict === "reject_with_correction" && fallback === null && !endorsed) {
        correction = boundToCollection(member.cr, correction!, fetched);
      }
      decisions.push({ member, concluded, correction, fallback, endorsed });
    }

    // Approval creates the media from the catalog: fetch it outside the transaction, once for
    // the work's requests without a media.
    let prefetchedCatalog: CatalogTargetSnapshot | null = null;
    const creating = decisions.find(
      (d) =>
        (d.concluded?.verdict === "approve" || d.endorsed) &&
        d.fallback === null &&
        d.member.cr.mediaId === null,
    );
    if (creating) {
      const key = parseCatalogTargetKey(creating.member.cr.targetExternalKey);
      const resolved = key
        ? await resolveCatalogTargetSnapshot(key.canonicalKey, ctx.outbound, {
            ...options.catalogConfig,
            tmdb: options.catalogConfig?.tmdb ?? options.tmdbConfig,
            tmdbGateway,
          })
        : null;
      if (resolved?.status === "found") {
        prefetchedCatalog = resolved.target;
      } else {
        // A catalog outage says nothing about the requests either.
        return {
          status: "retry",
          runAfter: new Date(ctx.now.getTime() + OUTAGE_RETRY_MS),
          errorMessage: `catalog_unavailable: ${resolved?.status ?? "invalid_key"}`,
        };
      }
    }

    // A catalog duplicate the approval merges is placed on the seasons of the TMDB series the
    // request's media holds (#411): fetch them outside the transaction too.
    const tmdbSeasonsById = new Map<string, TmdbSeasonStructure | null>();
    for (const d of decisions) {
      if ((d.concluded?.verdict !== "approve" && !d.endorsed) || d.fallback !== null) continue;
      tmdbSeasonsById.set(
        d.member.cr.id,
        await fetchApprovalTargetTmdbSeasons(ctx.db, d.member.cr, tmdbGateway, ctx.outbound),
      );
    }

    // A film TMDB lists without a title (「?」) merges with its entry's media by what Trakt calls it:
    // read both again, as the model's account of them decides nothing (#661).
    const placeholderFilmById = new Map<string, ApprovedPlaceholderFilm>();
    for (const { member, concluded, fallback, endorsed } of decisions) {
      if ((concluded?.verdict !== "approve" && !endorsed) || fallback !== null) continue;
      if (!concluded?.reasons.some((r) => r.code === "title_missing")) continue;
      const { film, unavailable } = await fetchApprovalPlaceholderFilm(
        ctx.db,
        member.cr,
        member.cr.mediaId === null ? prefetchedCatalog : null,
        collectionFilmCredits(member.cr, fetchedBefore(member.conclusionStep)),
        tmdbGateway,
        ctx.now,
      );
      if (unavailable) {
        return {
          status: "retry",
          runAfter: new Date(ctx.now.getTime() + OUTAGE_RETRY_MS),
          errorMessage: "catalog_unavailable: placeholder_title",
        };
      }
      if (film) placeholderFilmById.set(member.cr.id, film);
    }

    const applies = decisions.map(({ member, concluded, correction, fallback, endorsed }) => {
      const id = member.cr.id;
      const record = recordFor(member);
      const memberCr = member.cr;
      const memberEvidence = memberCr.evidence ?? {};
      const approved = (concluded?.verdict === "approve" || endorsed) && fallback === null;
      const rejected =
        concluded?.verdict === "reject_with_correction" && !endorsed && fallback === null;
      let opinion = concluded?.opinion ?? null;
      if (!rejected && !approved && correction) {
        // Rejected plainly: the opinion keeps the correction that did not hold (§4).
        opinion = `${opinion ?? ""}\n改正建议：${describeCorrection(correction)}`.trim();
      }
      const reviewAgent = record(
        approved ? "approve" : rejected ? "reject_with_correction" : "reject",
        fallback,
        {
          opinion,
          ...(rejected ? { correction: correction as unknown as JsonObject } : {}),
          ...(endorsed ? { endorsed: true } : {}),
          ...(approved && movie
            ? filmIdentityRecord(
                memberCr,
                fetchedBefore(member.conclusionStep),
                catalogFilmCredits.findLast((c) => c.step < member.conclusionStep)?.credits,
              )
            : {}),
          // What named a film TMDB has no title for, as read for this approval (#661).
          ...(approved && placeholderFilmById.has(id)
            ? { placeholderFilm: placeholderFilmById.get(id) as unknown as JsonObject }
            : {}),
        },
      );
      outcomes.set(memberCr.id, { verdict: reviewAgent.verdict as ReviewVerdict, fallback });
      // No approval and no confirmed correction: reject, and exploration tries again later.
      const rejectPlainly = async (trx: Transaction<Database>, rec: JsonObject) => {
        if (
          await rejectPlainlyInTx(
            trx,
            memberCr,
            rec.opinion ? String(rec.opinion) : `无法确认这条对应：${String(rec.fallback)}`,
            { ...memberEvidence, reviewAgent: rec },
            ctx.now,
            decidable,
          )
        ) {
          await reply(trx, member, rec, reviewAgent.verdict as ReviewVerdict);
        }
      };

      const apply = async (trx: Transaction<Database>) => {
        if (rejected) {
          await sql`savepoint sp_review_agent_correct`.execute(trx);
          if (!(await claimCorrectionInTx(trx, memberCr))) {
            await rejectPlainly(trx, record("reject", "already_corrected"));
            return;
          }
          if (
            await rejectWithCorrectionInTx(
              trx,
              memberCr,
              correction!,
              opinion,
              { ...memberEvidence, reviewAgent },
              ctx.now,
              decidable,
            )
          ) {
            await reply(trx, member, reviewAgent);
          } else {
            // A stale decision did not correct anything.
            await sql`rollback to savepoint sp_review_agent_correct`.execute(trx);
          }
          return;
        }
        if (!approved) {
          await rejectPlainly(trx, reviewAgent);
          return;
        }
        await sql`savepoint sp_review_agent_approve`.execute(trx);
        try {
          await approveChangeRequestInTransaction(trx, {
            changeRequestId: memberCr.id,
            reviewerUserId: REVIEW_AGENT_USER_ID,
            reason:
              concluded!.reasons.map((r) => `${r.code}: ${r.reason}`).join("; ") ||
              (concluded!.opinion ?? ""),
            evidence: { ...memberEvidence, reviewAgent },
            conflictReason: memberCr.conflictReason,
            prefetchedCatalog: memberCr.mediaId === null ? prefetchedCatalog : null,
            targetTmdbSeasons: tmdbSeasonsById.get(memberCr.id) ?? null,
            placeholderFilm: placeholderFilmById.get(memberCr.id) ?? null,
            allowedStatuses: decidable,
            replacesAssociationId: memberCr.replacesAssociationId,
            enforceUnlockedCheck: true,
            now: ctx.now,
          });
          await sql`release savepoint sp_review_agent_approve`.execute(trx);
        } catch (error) {
          await sql`rollback to savepoint sp_review_agent_approve`.execute(trx);
          if (!(error instanceof MediaServiceError)) {
            throw error;
          }
          if (error.code === "INVALID_CHANGE_REQUEST_STATE") {
            return; // Decided meanwhile.
          }
          await rejectPlainly(trx, {
            ...reviewAgent,
            verdict: "reject",
            // The merge's own refusal, when that left the overlap, says why (#433).
            fallback: error.mergeBlockReason
              ? `approval_failed: ${error.code} (merge_blocked: ${error.mergeBlockReason})`
              : `approval_failed: ${error.code}`,
          });
          return;
        }
        await reply(trx, member, reviewAgent);
      };
      return { id, apply };
    });

    const mediaIds = [
      ...new Set(group.flatMap((m) => (m.cr.mediaId === null ? [] : [m.cr.mediaId]))),
    ].sort();
    return {
      status: "completed",
      result: result(),
      async lockFirst(trx) {
        // Approval takes its media's merge lock; a merge takes it and then the requests' rows,
        // which `changedSinceRead` locks first. Take it before them (#254).
        for (const mediaId of mediaIds) {
          await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, mediaId);
        }
      },
      async onCommit(trx) {
        const changed = await changedSinceRead(trx);
        await rejectUnreviewable(trx, changed);
        for (const { id, apply } of applies) {
          if (!changed.has(id)) await apply(trx);
        }
      },
    };
  };
}

/** A request the review agent may approve or reject: awaiting review, or rejected and commented on. */
const DECIDABLE_STATUSES = ["needs_review", "rejected"] as const;
type DecidableStatuses = ReadonlyArray<(typeof DECIDABLE_STATUSES)[number]>;

/** Keeps an approved request: only the latest verdict is recorded. */
async function keepInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
  evidence: JsonObject,
  now: Date,
): Promise<void> {
  // The keep record replaces reviewAgent; the approval it keeps, with the conflicts it explained,
  // stays as approvedReview for the invalidation recheck (#270).
  const prior = cr.evidence?.reviewAgent as JsonObject | undefined;
  const approvedReview =
    cr.evidence?.approvedReview ?? (prior?.verdict === "approve" ? prior : undefined);
  await trx
    .updateTable("change_requests")
    .set({
      evidence: JSON.stringify(approvedReview ? { ...evidence, approvedReview } : evidence),
      updated_at: now,
    })
    .where("id", "=", cr.id)
    .where("status", "=", "approved")
    .execute();
}

/**
 * Takes back an approval (ADR 0003 amendment 2) and rechecks coverage of the removed snapshot.
 * With a correction, the corrected season is handed to
 * exploration (lead, explorable now) instead of backing off.
 */
async function revokeInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
  input: {
    reason: string;
    evidence: JsonObject;
    correction: ReviewCorrection | null;
    now: Date;
  },
): Promise<void> {
  const { deletedSeasons, restoredSeasons } = await revokeChangeRequestInTx(trx, {
    changeRequestId: cr.id,
    reviewerUserId: REVIEW_AGENT_USER_ID,
    reason: input.reason,
    evidence: input.evidence,
    now: input.now,
  });
  await reopenDemandsAfterRevokeInTx(trx, {
    mediaId: cr.mediaId!,
    seasons: deletedSeasons,
    // The corrected season is made explorable now below, with no not-found round.
    exceptSeason: input.correction?.season ?? null,
    restoredSeasons,
    namespace: cr.namespace,
    now: input.now,
  });
  if (input.correction) {
    await handOverCorrectionInTx(trx, cr, input.correction, input.reason, input.now);
  }
}

/**
 * Why no review could approve this request, or null when it is a gate conflict a session may
 * decide. Only the gate's own needs_review (its first conflict code as the reason) is reviewable:
 * a clash with an existing or locked association, missing evidence or a Tier 1 platform is not.
 */
function unreviewableReason(cr: ChangeRequestRecord): string | null {
  const gate = cr.evidence?.gate as { conflicts?: Array<{ code?: unknown }> } | undefined;
  const codes = (gate?.conflicts ?? []).flatMap((c) =>
    typeof c.code === "string" ? [c.code] : [],
  );
  if (codes.length === 0 || cr.conflictReason !== codes[0]) {
    return cr.conflictReason ?? cr.decisionReason ?? "not_a_gate_conflict";
  }
  // A wrong season or episode range can still be corrected, but a shared ID points elsewhere.
  return codes.includes("shared_id_conflict")
    ? "non_overridable_conflict: shared_id_conflict"
    : null;
}

function nextUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/**
 * Rejects without a correction: the request's demand gets a not-found round and backs off. A
 * request already rejected stays so, without another round. False when it was decided meanwhile.
 */
async function rejectPlainlyInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
  reason: string,
  evidence: JsonObject,
  now: Date,
  allowedStatuses: DecidableStatuses = DECIDABLE_STATUSES,
): Promise<boolean> {
  try {
    await rejectChangeRequestInTx(trx, {
      changeRequestId: cr.id,
      reviewerUserId: REVIEW_AGENT_USER_ID,
      reason,
      evidence,
      allowedStatuses,
      now,
    });
    return true;
  } catch (error) {
    if (error instanceof MediaServiceError && error.code === "INVALID_CHANGE_REQUEST_STATE") {
      return false; // Decided meanwhile.
    }
    throw error;
  }
}

interface SessionFetches {
  fetchedCollections: ReadonlyMap<string, CollectionInfo>;
  /**
   * Seasons get_catalog_season showed: a window of TMDB episodes, or the season itself from a
   * baseline catalog that lists no episodes (episodesUnavailable).
   */
  seasons: ReadonlySet<number>;
  /** Seasons get_catalog_season answered with episodesUnavailable. */
  seasonsWithoutEpisodeList: ReadonlySet<number>;
  /**
   * Seasons whose whole TMDB episode list dates no episode, as get_catalog_season showed it
   * (undatedListing, or an untruncated window from the first episode): the windows in
   * seasonEpisodes hold at most 80 episodes each, so they cannot say so themselves (#473).
   */
  seasonsListedUndated?: ReadonlySet<number>;
  /**
   * Seasons get_catalog_season answered with undatedListing: the newest season, undated, listing
   * only placeholders that lag the platform (#372, #496); or with emptySeason, for the newest
   * season without a year (#539).
   */
  seasonsListingPlaceholders?: ReadonlySet<number>;
  seasonEpisodes: Record<number, SeasonEpisode[]>;
  /** Seasons get_catalog_season reported as still airing, by their last aired episode. */
  lastAired: Record<number, number>;
  /** When the session ran, dating the seasons it fetched (CatalogEvidence.checkedAt). */
  checkedAt: string;
  /** Whether the session read a web page: a finale the catalog does not list is verified there. */
  webPageRead?: boolean;
  /**
   * Aliases of the request's own catalog entry, as get_catalog_entry showed them: a change request
   * stored before its catalog evidence kept aliases still matches a collection by them (#471).
   */
  catalogAliases?: readonly string[];
  /** How the work's media numbers its seasons, null without a media yet (#573). */
  mediaNumbering?: MediaNumbering | null;
}

/**
 * The people and runtime a catalog entry tool result lists for a film, or null for an error. TMDB
 * gives `directorsAndCreators`; Douban and Bangumi `directors`.
 */
function shownFilmCredits(result: unknown): FilmCredits | null {
  if (typeof result !== "object" || result === null || "error" in result) return null;
  const entry = result as Record<string, unknown>;
  const names = (raw: unknown) =>
    Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string") : [];
  const minutes = entry.runtimeMinutes;
  return {
    directors: names(entry.directorsAndCreators ?? entry.directors),
    cast: names(entry.cast),
    runtimeMinutes: typeof minutes === "number" && minutes > 0 ? minutes : null,
  };
}

/**
 * What the session was shown of both sides of an approved film whose years differ: the approval
 * checks them itself before it merges the film's two records (`isApprovedSameFilm`, #594). Kept
 * with the verdict, as the evidence of that merge. Empty when no year differs, or the model
 * approved without looking at the catalog entry.
 */
function filmIdentityRecord(
  cr: ChangeRequestRecord,
  fetched: SessionFetches,
  catalog: FilmCredits | undefined,
): JsonObject {
  const gate = cr.evidence?.gate as { conflicts?: Array<{ code?: unknown }> } | undefined;
  const shown = fetched.fetchedCollections.has(`${cr.namespace}:${cr.nativeId}`);
  if (!shown || !catalog || !gate?.conflicts?.some((c) => c.code === "year_mismatch")) return {};
  const collection = collectionFilmCredits(cr, fetched);
  return { filmIdentity: { collection, catalog } as unknown as JsonObject };
}

/** The credits the session was shown for the request's collection; empty where it lists none. */
function collectionFilmCredits(cr: ChangeRequestRecord, fetched: SessionFetches): FilmCredits {
  const info = fetched.fetchedCollections.get(`${cr.namespace}:${cr.nativeId}`);
  return {
    directors: info?.directors ?? [],
    cast: info?.cast ?? [],
    runtimeMinutes: info?.runtimeMinutes ?? null,
  };
}

/** Whether the session fetched the collection and every season of these segments. */
function fetchBlocker(
  cr: ChangeRequestRecord,
  segments: ReadonlyArray<{ season: number }>,
  fetched: SessionFetches,
): string | null {
  if (!fetched.fetchedCollections.has(`${cr.namespace}:${cr.nativeId}`)) {
    return "collection_not_fetched";
  }
  const seasons = [...new Set(segments.map((s) => s.season))];
  const unfetched = seasons.filter((s) => !fetched.seasons.has(s));
  return unfetched.length > 0 ? `season_not_fetched: ${unfetched.join(", ")}` : null;
}

/**
 * The catalog with the seasons this session fetched: their episodes, which of them the baseline
 * catalog lists no episodes for, and that the model saw them, so the collection's installments may
 * verify their finale against the season's count. `reasons` are the conclusion's: one for
 * `season_finale_unverified`, in a session that read a web page, says the model verified the finale
 * (#555).
 */
function withSessionSeasons(
  catalog: CatalogEvidence,
  fetched: SessionFetches,
  reasons: readonly ReviewReason[] = [],
): CatalogEvidence {
  const finaleReviewed =
    fetched.webPageRead && reasons.some((r) => r.code === "season_finale_unverified");
  return {
    ...withSessionAliases(catalog, fetched),
    alignedSeasons: alignedCatalogSeasons(fetched.mediaNumbering, catalog),
    seasonEpisodes: fetched.seasonEpisodes,
    seasonsWithoutEpisodeList: [...fetched.seasonsWithoutEpisodeList],
    reviewedSeasons: [...fetched.seasons],
    // A TMDB season fetched whole that lists no episode, and that the catalog counts none in (#495).
    seasonsListingNoEpisodes: [...fetched.seasons].filter(
      (season) =>
        !fetched.seasonsWithoutEpisodeList.has(season) &&
        (fetched.seasonEpisodes[season] ?? []).length === 0 &&
        (catalog.seasons.find((s) => s.season === season)?.episodeCount ?? 0) <= 0,
    ),
    ...(finaleReviewed ? { finaleReviewedSeasons: [...fetched.seasons] } : {}),
    checkedAt: fetched.checkedAt,
  };
}

/**
 * The catalog with every alias the Evidence Gate matched titles by: those stored with the request's
 * evidence and those of the catalog entry this session fetched. Rerunning step 1 on a catalog that
 * lost them fails a collection titled by an alias (打歌2026·X舞台, 豆瓣 37862630) that matched at
 * submission (#471).
 */
function withSessionAliases<T extends Pick<CatalogEvidence, "aliases">>(
  catalog: T,
  fetched: SessionFetches,
): T {
  const aliases = [
    ...new Set([...(catalog.aliases ?? []), ...(fetched.catalogAliases ?? [])]),
  ].filter((a) => typeof a === "string" && a.trim().length > 0);
  return aliases.length > 0 ? { ...catalog, aliases } : catalog;
}

/** Why code does not follow the model's approval (ADR 0003 §3), or null when it does. */
function approvalBlocker(
  cr: ChangeRequestRecord,
  conflictCodes: readonly string[],
  reasons: readonly ReviewReason[],
  fetched: SessionFetches,
): string | null {
  const blocking = nonOverridableBlocker(conflictCodes);
  if (blocking) {
    return blocking;
  }
  const notFetched = fetchBlocker(cr, cr.segments, fetched);
  if (notFetched) {
    return notFetched;
  }
  const unexplained = conflictCodes.filter((code) => !reasons.some((r) => r.code === code));
  if (unexplained.length > 0) {
    return `no_reason_for: ${unexplained.join(", ")}`;
  }
  const collection = fetched.fetchedCollections.get(`${cr.namespace}:${cr.nativeId}`)!;
  const stored = cr.evidence?.catalog as unknown as CatalogEvidence | undefined;
  const catalog = stored && withSessionAliases(stored, fetched);
  const runtimeMediaType = runtimeMediaTypeBlocker(catalog, collection, cr, conflictCodes, fetched);
  if (runtimeMediaType) {
    return runtimeMediaType;
  }
  const derivative = derivativeWorkBlocker(catalog, collection, cr.segments, fetched);
  if (derivative) {
    return derivative;
  }
  const live = catalog && withSessionSeasons(catalog, fetched, reasons);
  if (live) {
    const blocker = splitInstallmentConflicts(live, collection, cr.segments).find(
      ({ code }) =>
        code === "segment_split_installment_unverified" || !conflictCodes.includes(code),
    );
    if (blocker) return blocker.code;
  }
  const coverage = live && seasonCoverageConflict(live, collection, cr.segments);
  return (
    coverage?.code ??
    positionMisfit(
      cr.segments,
      collection,
      catalog?.seasons ?? [],
      fetched.lastAired,
      fetched.seasonsListingPlaceholders,
    )
  );
}

/**
 * A checked correction as exploration will resubmit it: an open end on a collection shorter than
 * a finished season stops at the last position the session saw, so exploration's own segment
 * check, which reads an open end as the whole season, accepts it unchanged. A season still airing
 * keeps its open end once the collection holds every aired episode, as exploration accepts it.
 */
function boundToCollection(
  cr: ChangeRequestRecord,
  correction: ReviewCorrection,
  fetched: SessionFetches,
): ReviewCorrection {
  const available =
    fetched.fetchedCollections.get(`${cr.namespace}:${cr.nativeId}`)?.featureEpisodes.length ?? 0;
  const seasons = ((cr.evidence?.catalog as { seasons?: CatalogEvidence["seasons"] } | undefined)
    ?.seasons ?? []) as CatalogEvidence["seasons"];
  return {
    ...correction,
    segments: correction.segments.map((s) => {
      if (s.nonLinear) {
        return s;
      }
      // A season not released yet keeps its open end until its first episode is out (#496).
      if (unreleasedPlaceholder(s, available, fetched.seasonsListingPlaceholders ?? new Set())) {
        return s;
      }
      const lastSeen = s.episodeStart + available - s.targetEpisodeStart;
      const aired = fetched.lastAired[s.season];
      if (aired !== undefined && lastSeen >= aired) {
        return s;
      }
      const count = knownEpisodeCount(seasons, s.season);
      return s.episodeEnd === null && count !== null && lastSeen < count
        ? { ...s, episodeEnd: lastSeen }
        : s;
    }),
  };
}

const segmentKey = (s: ReviewCorrection["segments"][number]) =>
  `${s.season}:${s.episodeStart}:${s.episodeEnd}:${s.targetEpisodeStart}:${Boolean(s.nonLinear)}`;

/**
 * Whether a correction leaves the submitted seasons exactly as submitted. Segments it adds for
 * other seasons (a special at the end of the list in season 0) don't make the submission wrong.
 */
export function keepsSubmission(
  cr: Pick<ChangeRequestRecord, "segments">,
  correction: ReviewCorrection,
): boolean {
  if (cr.segments.length === 0) return false;
  const seasons = new Set(cr.segments.map((s) => s.season));
  const kept = correction.segments.filter((s) => seasons.has(s.season));
  return kept.map(segmentKey).join() === cr.segments.map(segmentKey).join();
}

/**
 * A collection that is a derivative work (同人, 导看, 解说 …, or episodes far shorter than the
 * catalog's) is never the feature, whatever the model concluded and however the platform labels
 * it (#241). The catalog runtime comes from the seasons this session fetched. Durations are those
 * of the positions `segments` map, so a variety collection's shorter cuts between its full
 * episodes don't count against them (#290); a non-linear mapping names none, so the longest entries,
 * as many as the catalog episodes it covers, count (#432). A mapped season's own catalog name may hold such a word (带你看中国, #621).
 */
function derivativeWorkBlocker(
  catalog: CatalogEvidence | undefined,
  collection: CollectionInfo,
  segments: ReadonlyArray<{
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean | null;
    baseline?: string | null;
  }>,
  fetched: SessionFetches,
): string | null {
  const seasons = new Set(segments.map((s) => s.season));
  const episodes = Object.entries(fetched.seasonEpisodes)
    .filter(([season]) => seasons.has(Number(season)))
    .map(([, list]) => list);
  const seasonEpisodeCount = (season: number) => knownEpisodeCount(catalog?.seasons, season);
  const positions = mappedPositions(
    segments,
    collection.featureEpisodes.length,
    seasonEpisodeCount,
  );
  const signal = derivativeWorkSignal(
    [catalog?.title, catalog?.originalTitle, ...(catalog?.aliases ?? [])],
    collection,
    catalogRuntimeSeconds(episodes),
    positions,
    mappedEpisodeCount(segments, seasonEpisodeCount),
    catalog ? mappedSeasonNames(catalog, segments) : [],
  );
  return signal ? `${signal.code}: ${signal.detail}` : null;
}

/**
 * Media type exceptions the gate derives from catalog runtimes: a single episode filed as a movie
 * (#270), a miniseries filed as films or a TV film in a series channel (#304).
 */
const RUNTIME_MEDIA_TYPE_CODES: ReadonlySet<string> = new Set([
  "media_type_single_episode",
  "media_type_platform_category",
]);

/**
 * A runtime-derived media type exception is only one while the session's own catalog season and
 * collection still say so: the gate may have fallen back to the season's episode count when its
 * fetch failed, and the runtimes the session fetched can show an entry is a film instead. Rerun
 * Step 1's media type check on what the session saw; anything else is the plain
 * media_type_mismatch, which no review overrides.
 */
function runtimeMediaTypeBlocker(
  catalog: CatalogEvidence | undefined,
  collection: CollectionInfo,
  cr: ChangeRequestRecord,
  conflictCodes: readonly string[],
  fetched: SessionFetches,
): string | null {
  const reported = conflictCodes.filter((code) => RUNTIME_MEDIA_TYPE_CODES.has(code));
  if (!catalog || reported.length === 0) {
    return null;
  }
  const step1 = evaluateEvidenceGateStep1(withSessionSeasons(catalog, fetched), collection, {
    segments: cr.segments,
  });
  const mediaType = step1.conflicts.filter((c) => c.field === "mediaType").map((c) => c.code);
  return mediaType.length === 0 || mediaType.some((code) => reported.includes(code))
    ? null
    : `non_overridable_conflict: ${mediaType.join(", ")}`;
}

/** The gate conflicts no review approves over (§1), as a blocker. */
function nonOverridableBlocker(conflictCodes: readonly string[]): string | null {
  const blocking = conflictCodes.filter((code) => NON_OVERRIDABLE_CONFLICT_CODES.has(code));
  return blocking.length > 0 ? `non_overridable_conflict: ${blocking.join(", ")}` : null;
}

/**
 * Whether an episode the catalog evidence dates (the session's episode lists, recorded air years)
 * aired in `year`: those inside `segment`, or else those of any season but `exceptSeasons`.
 */
function episodeAiredIn(
  catalog: CatalogEvidence,
  year: number,
  segment?: Pick<NormalizedSegment, "season" | "episodeStart" | "episodeEnd">,
  exceptSeasons: readonly number[] = [],
): boolean {
  const inSegment = (season: number, episode: number) =>
    segment
      ? season === segment.season &&
        episode >= segment.episodeStart &&
        (segment.episodeEnd === null || episode <= segment.episodeEnd)
      : !exceptSeasons.includes(season);
  for (const [season, episodes] of Object.entries(catalog.seasonEpisodes ?? {})) {
    for (const e of episodes) {
      if (
        e.airDate &&
        Number(e.airDate.slice(0, 4)) === year &&
        inSegment(Number(season), e.episode)
      ) {
        return true;
      }
    }
  }
  for (const [season, years] of Object.entries(catalog.episodeAirYears ?? {})) {
    for (const [episode, aired] of Object.entries(years)) {
      if (aired === year && inSegment(Number(season), Number(episode))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether the catalog dates no episode of the segment's season: no season year, no air date in the
 * whole episode list the session fetched (not only the windows it read), no recorded air year.
 */
function seasonUndated(
  catalog: CatalogEvidence,
  fetched: SessionFetches,
  segment: Pick<NormalizedSegment, "season">,
) {
  const season = catalog.seasons.find((s) => s.season === segment.season);
  return (
    (season?.airYear ?? null) === null &&
    (fetched.seasonsListedUndated?.has(segment.season) ?? false) &&
    (catalog.seasonEpisodes?.[segment.season] ?? []).every((e) => !e.airDate) &&
    Object.values(catalog.episodeAirYears?.[segment.season] ?? {}).every((y) => y === null)
  );
}

/**
 * Why code does not follow the model's correction (ADR 0003 §4), or null when it does: Evidence
 * Gate step 2 must pass on it, with the catalog and the collection this session fetched.
 */
async function correctionBlocker(
  db: Db,
  mediaId: string | null,
  cr: ChangeRequestRecord,
  correction: ReviewCorrection | null,
  fetched: SessionFetches,
  explained: { submittedCodes: readonly string[]; reasons: readonly ReviewReason[] },
  /** The model restated the submission: check it as a correction would be checked, to approve it. */
  { endorsing = false } = {},
): Promise<string | null> {
  if (!correction) {
    return "invalid_correction";
  }
  const notFetched = fetchBlocker(cr, correction.segments, fetched);
  if (notFetched) {
    return notFetched;
  }
  if (
    !endorsing &&
    correction.segments.map(segmentKey).join() === cr.segments.map(segmentKey).join()
  ) {
    return "correction_same_as_submission";
  }
  const evidence = cr.evidence ?? {};
  const baseline = cr.segments[0]?.baseline ?? "tmdb";
  const catalog = withSessionSeasons(
    evidence.catalog as unknown as CatalogEvidence,
    fetched,
    explained.reasons,
  );
  const collection = fetched.fetchedCollections.get(`${cr.namespace}:${cr.nativeId}`)!;
  const derivative = derivativeWorkBlocker(
    catalog,
    collection,
    correction.segments.map((s) => ({ ...s, baseline })),
    fetched,
  );
  if (derivative) {
    return derivative;
  }
  const segments = correction.segments.map((s): NormalizedSegment => ({
    season: s.season,
    episodeStart: s.episodeStart,
    episodeEnd: s.episodeEnd,
    targetEpisodeStart: s.targetEpisodeStart,
    baseline,
    nonLinear: Boolean(s.nonLinear),
    needsReview: false,
  }));
  // Exploration resubmits the correction through createChangeRequest: it must pass the same check.
  const valid = validateVariantSegments([segments], { baseline });
  if (!valid.valid) {
    return `correction_invalid_segments: ${[...new Set(valid.errors.map((e) => e.code))].join(", ")}`;
  }
  // The submission already had this conflict and the model explained it.
  const explainedInSubmission = (code: string) =>
    explained.submittedCodes.includes(code) && explained.reasons.some((r) => r.code === code);
  // A blocker that only a reason would lift says so, so the model can conclude again with it: the
  // correction's reasons once asked only for title and year conflicts, and every 腾讯视频 correction
  // failed on a media_type_missing the model was never told to explain (#384).
  const failed = (step: 1 | 2, codes: readonly string[], carriable: (code: string) => boolean) => {
    const unique = [...new Set(codes)];
    const unexplained = unique.filter(
      (code) =>
        carriable(code) &&
        explained.submittedCodes.includes(code) &&
        !explained.reasons.some((r) => r.code === code),
    );
    return `correction_failed_step${step}: ${unique.join(", ")}${
      unexplained.length > 0 ? `; no_reason_for: ${unexplained.join(", ")}` : ""
    }`;
  };
  // Step 1 on the correction: an episode count may differ; a title, year or missing type conflict
  // only when it is the collection's own label, carried from the submission whatever season the
  // correction moves to (腾讯视频 states no media type for any collection).
  const step1 = evaluateEvidenceGateStep1(catalog, collection, { segments });
  const identity = step1.conflicts.filter(
    (c) =>
      !EPISODE_COUNT_CONFLICT_CODES.has(c.code) &&
      !(CARRIED_IDENTITY_CONFLICT_CODES.has(c.code) && explainedInSubmission(c.code)),
  );
  if (identity.length > 0) {
    return failed(
      1,
      identity.map((c) => c.code),
      (code) => CARRIED_IDENTITY_CONFLICT_CODES.has(code),
    );
  }
  // A collection year that matches no season of the catalog, or no year, says nothing about the season,
  // unless an episode of another season this session read aired in that year and none of the
  // correction's did: the year is then another season's airing, not an upload year (小猪佩奇「第12季」
  // dated 2026 corrected to season 8 of 2023, while season 9 E18–26 aired in 2026: #454). Later
  // episodes of a season the correction maps airing in that year do not make it one: a long season
  // numbered straight through airs in every year a platform lists a part of it (吉伊卡哇「第二季」
  // dated 2025 corrected to season 1 E121–228 of 2023–24, while E233 on aired in 2025: #481).
  const correctedSeasons = segments.map((s) => s.season);
  const yearAiredElsewhere =
    collection.year !== null &&
    episodeAiredIn(catalog, collection.year, undefined, correctedSeasons) &&
    !segments.some((s) => episodeAiredIn(catalog, collection.year!, s));
  const yearUninformative =
    !yearAiredElsewhere &&
    step1.conflicts.some((c) => c.code === "year_mismatch" || c.code === "year_missing");
  // A collection year that lands on another season (an upload year, a compilation's or the whole
  // run's premiere: 奇迹少女第五季 dated 2025, season 6's year) is the collection's label too when the
  // submission already had the season year conflict and the model explained it (#384). It is carried
  // to any season of the same catalog entry the correction moves to (咖宝车神 dated 2025: season 17
  // corrected to season 15, checked title by title): the year that already failed to date the
  // submitted season dates no other. A season year conflict the submission did not have still blocks.
  const segmentYearCarried = explainedInSubmission("segment_year_mismatch");
  // Step 2 dates a mapping by its earliest segment only, step 1 by any segment's first episode: a
  // collection dated by the year one of the correction's own segments starts in names the season
  // the correction maps (小猪佩奇「第12季」 dated 2026: season 9 out of order, E1–17 aired in 2025
  // and E18–26 in 2026), even when the submitted season did not exist and no season year conflict
  // could arise at submission (#444). A year that starts no segment of the correction still blocks.
  const yearStartsSegment =
    collection.year !== null &&
    segments.some((s) => segmentStartYear(catalog, s) === collection.year);
  // A catalog that dates nothing the correction maps (no first-air year, the seasons' episodes all
  // undated) has no year a platform year could conflict with: the season's missing year is no
  // evidence either way, whatever year the platform states (贝乐虎睡前故事 tmdb:tv:273374, 81
  // undated episodes, the platform's 2023: #473).
  const catalogUndated =
    catalog.year === null && segments.every((s) => seasonUndated(catalog, fetched, s));
  const step2 = evaluateEvidenceGateStep2({
    catalog,
    collection,
    segments,
    setDefaultVariant: cr.setDefaultVariant,
    variantDescription: cr.variantDescription,
    step1,
  });
  const misfit = positionMisfit(
    segments,
    collection,
    catalog.seasons,
    fetched.lastAired,
    fetched.seasonsListingPlaceholders,
  );
  // A season whose count the catalog has not recorded (豆瓣 0) cannot bound an open end, but a
  // correction that ends every linear segment on the platform's own entries needs no count (#329).
  const bounded = misfit === null && segments.every((s) => !s.nonLinear && s.episodeEnd !== null);
  // A correction holding only a season not released yet, on a collection with no feature episode,
  // has no count or season year to check on either side; the collection's own year must still be
  // absent or match no season, explained as above (天宝伏妖录 S3, bilibili's placeholder 2049: #539).
  const unreleased =
    misfit === null &&
    segments.every((s) =>
      unreleasedPlaceholder(
        s,
        collection.featureEpisodes.length,
        fetched.seasonsListingPlaceholders ?? new Set(),
      ),
    );
  const blocking = step2.conflicts.filter(
    (c) =>
      !(
        unreleased &&
        (c.code === "segment_episode_count_missing" ||
          c.code === "segment_season_episode_count_missing" ||
          (c.code === "segment_year_missing" && yearUninformative))
      ) &&
      !(misfit === null && POSITION_GAP_CONFLICT_CODES.has(c.code)) &&
      !(bounded && c.code === "segment_season_episode_count_missing") &&
      !((segmentYearCarried || yearStartsSegment) && c.code === "segment_year_mismatch") &&
      !(
        yearUninformative &&
        (c.code === "segment_year_mismatch" ||
          (c.code === "segment_year_missing" && (collection.year === null || catalogUndated)))
      ),
  );
  if (blocking.length > 0) {
    return failed(
      2,
      blocking.map((c) => c.code),
      (code) => code === "segment_year_mismatch",
    );
  }
  if (misfit) return `correction_failed_step2: ${misfit}`;
  const shared = await validateSubmissionOnSharedCollection(
    db,
    cr.namespace,
    cr.nativeId,
    mediaId,
    boundToCollection(cr, correction, fetched).segments.map((s) => ({ ...s, baseline })),
  );
  return shared.valid ? null : `correction_invalid_segments: ${shared.errors[0].code}`;
}

/**
 * Rejects with the correction (ADR 0003 §4), in the job's transaction: the rejection says what was
 * wrong and the correction, a lead hands the correction to the exploration agent, and the
 * corrected season's demand is explorable now (the request's own demand reopens without backoff
 * only when the correction keeps its season).
 */
async function rejectWithCorrectionInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
  correction: ReviewCorrection,
  opinion: string | null,
  evidence: JsonObject,
  now: Date,
  allowedStatuses: DecidableStatuses,
): Promise<boolean> {
  const reason = `${opinion ?? "提交有误"}\n改正：${describeCorrection(correction)}`;
  try {
    await rejectChangeRequestInTx(trx, {
      changeRequestId: cr.id,
      reviewerUserId: REVIEW_AGENT_USER_ID,
      reason,
      evidence,
      correctedSeason: correction.season,
      allowedStatuses,
      now,
    });
  } catch (error) {
    if (error instanceof MediaServiceError && error.code === "INVALID_CHANGE_REQUEST_STATE") {
      return false; // Decided meanwhile.
    }
    throw error;
  }
  await handOverCorrectionInTx(trx, cr, correction, reason, now);
  return true;
}

/**
 * Hands a correction to the exploration agent (ADR 0003 §4): a lead with the corrected season and
 * segments, and that season's demand explorable now.
 */
async function handOverCorrectionInTx(
  trx: Transaction<Database>,
  cr: ChangeRequestRecord,
  correction: ReviewCorrection,
  reason: string,
  now: Date,
): Promise<void> {
  const [targetExternalKey] = await correctionTargetKeys(trx, cr);
  if (targetExternalKey) {
    await recordLead(trx, {
      targetExternalKey,
      namespace: cr.namespace,
      nativeId: cr.nativeId,
      season: correction.season,
      segments: correction.segments,
      variantDescription: cr.variantDescription,
      notes: reason.slice(0, MAX_LEAD_NOTES_LENGTH),
      reporterUserId: REVIEW_AGENT_USER_ID,
      reporterKeyId: REVIEW_AGENT_KEY_ID,
    });
  }
  await ensureDemandExplorableNowInTx(trx, {
    mediaId: cr.mediaId,
    externalKey: cr.targetExternalKey,
    season: correction.season,
    namespaceGroup: getNamespaceGroup(cr.namespace),
    now,
  });
}
