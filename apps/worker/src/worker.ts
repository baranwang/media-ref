import type {
  ExecutionContext,
  MessageBatch,
  ScheduledController,
  Tracing,
} from "@cloudflare/workers-types";
import type { AgentJobType } from "./agent-jobs.ts";
import {
  AVAILABILITY_REFRESH_JOB_TYPE,
  claimDueJobs,
  startLeasedJob,
  completeJobWithFencing,
  convergeDuplicateMedia,
  createAvailabilityRefreshJobHandler,
  createEvidenceCheckJobHandler,
  createExplorationAgentExecutor,
  createExplorationJobHandler,
  createInvalidationRecheckJobHandler,
  createReviewAgentJobHandler,
  createCatalogSeasonRecheckJobHandler,
  createReviewRulesRecheckJobHandler,
  DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
  createSeedEvidenceCheckJobHandler,
  createTmdbDailyExportsJobHandler,
  createTmdbSyncJobHandler,
  resolveExplorationAgentConfig,
  resolveExplorationSchedulerConfig,
  enqueueTmdbDailyExportsIfDue,
  enqueueTmdbDailySyncIfDue,
  EVIDENCE_CHECK_JOB_TYPE,
  EXPLORATION_JOB_TYPE,
  failJobWithFencing,
  getJobById,
  inJobPhase,
  isLockNotAvailableError,
  jobPhaseOf,
  LOCK_CONTENTION_ERROR_PREFIX,
  releaseDemandAfterFailedExploration,
  renewExplorationDemandLeasesInTx,
  INVALIDATION_RECHECK_JOB_TYPE,
  releaseLeaseOnDispatchFailure,
  rescheduleJobWithFencing,
  enqueueAvailabilityRefreshes,
  enqueueCatalogSeasonRechecks,
  requeueCatalogDemandsForMergeRules,
  clearGrownSeasonSegmentFlags,
  enqueueReviewRulesRechecks,
  enqueuePendingEvidenceChecks,
  enqueuePendingReviews,
  enqueueTmdbLookupDemands,
  REVIEW_AGENT_JOB_TYPE,
  REVIEW_RULES_RECHECK_JOB_TYPE,
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  scheduleExplorationJobs,
  retryFailedSeedEvidenceChecks,
  SEED_EVIDENCE_CHECK_JOB_TYPE,
  TMDB_DAILY_EXPORTS_JOB_TYPE,
  TMDB_SYNC_JOB_TYPE,
  type AdapterRegistry,
  type BackgroundJob,
  type CatalogGatewayConfig,
  type EvidenceGateStep2Evaluator,
  type ExplorationAgentConfig,
  type ExplorationExecutor,
  type ExplorationSchedulerConfig,
  type ExternalKeyCatalogVerifier,
  type JobHandlerRegistry,
  type JobQueueMessage,
  type JobQueueSender,
  type JobWriteBack,
  type OutboundClient,
  type ReviewAgentConfig,
  type TmdbGateway,
  type TmdbGatewayConfig,
} from "@media-ref/core";
import type { Database, Db } from "@media-ref/db";
import type { Transaction } from "kysely";

export const DEFAULT_JOB_BATCH_SIZE = 20;
export const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000;
// How long a claimed job's message may wait in the queue before cron takes it as lost and claims
// the job again, spending an attempt. A job's own lease starts on delivery (startLeasedJob), so
// this only bounds queue delay and the recovery of a lost message (#284).
export const DEFAULT_DISPATCH_LEASE_DURATION_MS = 30 * 60 * 1000;
// Slack on a demand lease past the job lease it must outlive.
const DEMAND_LEASE_SLACK_MS = 60 * 1000;
export const DEFAULT_RETRY_DELAY_MS = 60 * 1000;
// Per-request cap on catalog calls (TMDB, Trakt, TVDB, Douban, ...). Without it a hung request
// waits until the platform kills the invocation at its wall-clock limit.
export const DEFAULT_CATALOG_TIMEOUT_MS = 30 * 1000;
// Wall clock of one queue consumer or cron invocation (no `limits` in cloudflare.config.ts).
const INVOCATION_WALL_TIME_MS = 15 * 60 * 1000;
// Pause before writing a failed run again on a fresh connection, after the first write failed.
export const DEFAULT_ERROR_WRITE_RETRY_DELAY_MS = 1000;
// Delay of the queued write-back when neither database write went through.
export const WRITE_BACK_DELAY_SECONDS = 30;
// Error text carried in a write-back message; the queue caps a message at 128 KB.
const WRITE_BACK_ERROR_MESSAGE_MAX_LENGTH = 4000;

export interface BackgroundWorkerConfig {
  batchSize?: number;
  /** A job's lease from the delivery of its message; some job types get longer ones. */
  leaseDurationMs?: number;
  /** See `DEFAULT_DISPATCH_LEASE_DURATION_MS`. */
  dispatchLeaseDurationMs?: number;
  dispatchFailureRetryDelayMs?: number;
  defaultRetryDelayMs?: number;
  errorWriteRetryDelayMs?: number;
  jobTypes?: readonly string[];
  dockerAgentJobs?: readonly AgentJobType[];
  catalog?: CatalogGatewayConfig;
  tmdb?: TmdbGatewayConfig;
  enableDailyTmdbSync?: boolean;
  enableDailyTmdbExportsSync?: boolean;
  tmdbExportsBaseUrl?: string;
  exploration?: Partial<ExplorationSchedulerConfig>;
  explorationAgent?: ExplorationAgentConfig;
  reviewAgent?: ReviewAgentConfig;
  enableExplorationScheduling?: boolean;
}

export interface BackgroundWorkerDeps {
  tracing?: Tracing;
  db: Db;
  /**
   * Opens a database handle on a new connection, used once to retry recording a failed run after
   * the pooled connection failed. The worker destroys it after that write.
   */
  openDb?: () => Db;
  outbound: OutboundClient;
  queue: JobQueueSender;
  adapterRegistry?: AdapterRegistry;
  tmdbGateway?: TmdbGateway;
  evaluateStep2?: EvidenceGateStep2Evaluator;
  explorationExecutor?: ExplorationExecutor;
  explorationCatalogVerifier?: ExternalKeyCatalogVerifier;
  handlers?: JobHandlerRegistry;
  config?: BackgroundWorkerConfig;
  now?: () => Date;
}

export interface ScheduledRunSummary {
  claimed: number;
  dispatched: number;
  dispatchFailed: number;
}

export interface QueueBatchSummary {
  processed: number;
  completed: number;
  discarded: number;
  rescheduled: number;
  failed: number;
  retriedInQueue: number;
  /** Failed runs whose record went to a delayed write-back message instead of the database. */
  writeBackQueued: number;
  /** Failed runs nothing could record; cron reclaims them when their lease expires. */
  errorUnrecorded: number;
}

export interface BackgroundWorker {
  scheduled(
    controller?: ScheduledController,
    env?: unknown,
    ctx?: ExecutionContext,
  ): Promise<ScheduledRunSummary>;
  queue(
    batch: MessageBatch<JobQueueMessage>,
    env?: unknown,
    ctx?: ExecutionContext,
  ): Promise<QueueBatchSummary>;
}

function resolveScheduledNow(
  controller: ScheduledController | undefined,
  clock: (() => Date) | undefined,
): Date {
  if (clock) {
    return clock();
  }
  if (controller && Number.isFinite(controller.scheduledTime) && controller.scheduledTime > 0) {
    return new Date(controller.scheduledTime);
  }
  return new Date();
}

function resolveNow(clock: (() => Date) | undefined): Date {
  return clock ? clock() : new Date();
}

function isValidJobQueueMessage(value: unknown): value is JobQueueMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.jobId === "string" &&
    candidate.jobId.length > 0 &&
    typeof candidate.jobType === "string" &&
    candidate.jobType.length > 0 &&
    typeof candidate.leaseGeneration === "number" &&
    Number.isInteger(candidate.leaseGeneration) &&
    candidate.leaseGeneration > 0 &&
    (candidate.dispatchLeaseExpiresAt === undefined ||
      (typeof candidate.dispatchLeaseExpiresAt === "string" &&
        Number.isFinite(Date.parse(candidate.dispatchLeaseExpiresAt)))) &&
    typeof candidate.payload === "object" &&
    candidate.payload !== null &&
    !Array.isArray(candidate.payload) &&
    (candidate.writeBack === undefined || isValidWriteBack(candidate.writeBack))
  );
}

function isValidWriteBack(value: unknown): value is JobWriteBack {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.errorMessage !== "string") {
    return false;
  }
  return (
    candidate.action === "fail" ||
    (candidate.action === "reschedule" &&
      typeof candidate.runAfter === "string" &&
      Number.isFinite(Date.parse(candidate.runAfter)))
  );
}

export function logJobEvent(
  tracing: Tracing | undefined,
  level: "error" | "warn",
  event: string,
  jobId: string | null,
  jobType: string,
  error: unknown,
) {
  // Drivers and upstreams can put request data in exceptions. Only expose diagnostic codes.
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
  const status =
    error instanceof Error ? /\bHTTP ([1-5]\d\d)\b/i.exec(error.message)?.[1] : undefined;
  const message = /^(?:[0-9A-Z]{5}|ECONNRESET|ECONNREFUSED|ETIMEDOUT)$/.test(code)
    ? `Operation failed (${code})`
    : status
      ? `Upstream HTTP ${status}`
      : "Operation failed";
  // The step that threw (see inJobPhase), e.g. `commit.decide.approve`: only fixed step names.
  const phase = jobPhaseOf(error);
  // Issues alerts carry only the message, so name the step and job type there; the span gets the jobId.
  tracing?.getActiveSpan()?.setAttributes({
    "job.event": event,
    "job.type": jobType,
    "job.id": jobId ?? undefined,
    "job.phase": phase,
  });
  console[level]({
    event,
    jobId,
    jobType,
    ...(phase ? { phase } : {}),
    error: `${event} (${jobType}${phase ? ` @ ${phase}` : ""}): ${message}`,
  });
}

function boundWriteBack(writeBack: JobWriteBack): JobWriteBack {
  return {
    ...writeBack,
    errorMessage: writeBack.errorMessage.slice(0, WRITE_BACK_ERROR_MESSAGE_MAX_LENGTH),
  };
}

const sleep = (ms: number) =>
  ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

type RunnerDeps = Omit<BackgroundWorkerDeps, "queue">;

function createJobRunner(deps: RunnerDeps, queue?: JobQueueSender) {
  const logJobError = logJobEvent.bind(null, deps.tracing, "error");
  const leaseDurationMs = deps.config?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const dispatchLeaseDurationMs =
    deps.config?.dispatchLeaseDurationMs ?? DEFAULT_DISPATCH_LEASE_DURATION_MS;
  const explorationBudget = resolveExplorationAgentConfig(
    deps.config?.explorationAgent,
  ).maxDurationMs;
  // Leases from delivery. An exploration job also binds its media before the session clock starts.
  const leaseDurationMsByType: Readonly<Record<string, number>> = {
    [EXPLORATION_JOB_TYPE]: Math.max(leaseDurationMs, explorationBudget + 5 * 60_000),
    // tmdb_sync has no session budget and may use the whole invocation. A shorter lease lets cron
    // claim a second copy while the first still runs, and fencing then drops the first's result.
    [TMDB_SYNC_JOB_TYPE]: Math.max(leaseDurationMs, INVOCATION_WALL_TIME_MS + 5 * 60_000),
    // A review refuses to start with less than its session budget left (see review-agent.ts).
    [REVIEW_AGENT_JOB_TYPE]: Math.max(
      leaseDurationMs,
      (deps.config?.reviewAgent?.maxDurationMs ?? DEFAULT_REVIEW_AGENT_MAX_DURATION_MS) +
        5 * 60_000,
    ),
  };
  const executionLeaseMs = (jobType: string) => leaseDurationMsByType[jobType] ?? leaseDurationMs;
  // A demand must outlive its job's dispatch lease plus its execution lease; otherwise the
  // scheduler supersedes a session that is still queued or running and throws its result away.
  // Claiming or starting the job renews it for as long again (renewDemandLeases).
  const explorationConfig = {
    ...deps.config?.exploration,
    leaseDurationMs: Math.max(
      resolveExplorationSchedulerConfig(deps.config?.exploration).leaseDurationMs,
      dispatchLeaseDurationMs + executionLeaseMs(EXPLORATION_JOB_TYPE) + DEMAND_LEASE_SLACK_MS,
    ),
    // The seasons of one media sharing a job (#239) share one session budget, so the job keeps
    // the lease of a single run; a season left without time goes to the next job.
    batchTimeBudgetMs: Math.min(
      deps.config?.exploration?.batchTimeBudgetMs ?? explorationBudget,
      explorationBudget,
    ),
  };
  // Runs after the job rows are taken, in the claim or start transaction (see locks.ts).
  const renewDemandLeases = (
    trx: Transaction<Database>,
    jobs: readonly BackgroundJob[],
    now: Date,
  ): Promise<void> => {
    const payloads = jobs.flatMap((job) =>
      job.jobType === EXPLORATION_JOB_TYPE ? [job.payload] : [],
    );
    return payloads.length === 0
      ? Promise.resolve()
      : renewExplorationDemandLeasesInTx(trx, {
          payloads,
          leaseExpiresAt: new Date(now.getTime() + explorationConfig.leaseDurationMs),
          now,
        });
  };
  type JobRef = { id: string; jobType: string; leaseGeneration: number };
  // A job that failed for good: an exploration job also releases its demand with a backoff. One
  // transaction, so a lost connection cannot leave the job failed and its demand still leased.
  const failJob = (job: JobRef, errorMessage: string, now: Date, db: Db = deps.db) =>
    db.transaction().execute(async (trx) => {
      const result = await failJobWithFencing(trx, {
        jobId: job.id,
        leaseGeneration: job.leaseGeneration,
        errorMessage,
        now,
      });
      if (result.applied && job.jobType === EXPLORATION_JOB_TYPE) {
        // The stored payload, not the delivered one: a run that bound an external-key demand to
        // its media rewrote it to name the media demand it leased instead.
        await releaseDemandAfterFailedExploration(trx, {
          payload: result.job.payload,
          now,
          config: explorationConfig,
        });
      }
      return result;
    });
  // Records a failed run. Fenced by generation, so applying it twice, or after a newer lease, is a
  // no-op; it never runs the handler.
  const writeBackJob = (job: JobRef, writeBack: JobWriteBack, now: Date, db: Db = deps.db) =>
    inJobPhase(writeBack.action, () =>
      writeBack.action === "fail"
        ? failJob(job, writeBack.errorMessage, now, db)
        : rescheduleJobWithFencing(db, {
            jobId: job.id,
            leaseGeneration: job.leaseGeneration,
            runAfter: new Date(writeBack.runAfter),
            errorMessage: writeBack.errorMessage,
            now,
          }),
    );
  const errorWriteRetryDelayMs =
    deps.config?.errorWriteRetryDelayMs ?? DEFAULT_ERROR_WRITE_RETRY_DELAY_MS;
  /**
   * Records a run that threw. When the pooled connection fails too (#222), retries once on a new
   * connection, then hands the write to a delayed queue message. Retrying the delivered message
   * would not help: an exploration redelivery is fenced out by its dispatch deadline and the job
   * would stay leased, its error lost, until the execution lease expired.
   */
  const recordJobError = async (
    job: JobRef,
    writeBack: JobWriteBack,
    now: Date,
    message?: JobQueueMessage,
  ): Promise<"applied" | "stale" | "queued" | "recoverAfterExpiry"> => {
    try {
      return (await writeBackJob(job, writeBack, now)).applied ? "applied" : "stale";
    } catch (error) {
      logJobError("job_error_write_failed", job.id, job.jobType, error);
    }
    await sleep(errorWriteRetryDelayMs);
    const freshDb = deps.openDb?.();
    try {
      return (await writeBackJob(job, writeBack, now, freshDb ?? deps.db)).applied
        ? "applied"
        : "stale";
    } catch (error) {
      logJobError("job_error_write_retry_failed", job.id, job.jobType, error);
    } finally {
      if (freshDb) {
        try {
          await freshDb.destroy();
        } catch (error) {
          logJobError("error_write_connection_close_failed", job.id, job.jobType, error);
        }
      }
    }
    if (!queue || !message) return "recoverAfterExpiry";
    try {
      await queue.send(
        { ...message, writeBack: boundWriteBack(writeBack) },
        { delaySeconds: WRITE_BACK_DELAY_SECONDS },
      );
      return "queued";
    } catch (error) {
      logJobError("job_error_write_back_dispatch_failed", job.id, job.jobType, error);
      return "recoverAfterExpiry";
    }
  };
  const defaultRetryDelayMs = deps.config?.defaultRetryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const handlers: JobHandlerRegistry = {
    [EVIDENCE_CHECK_JOB_TYPE]: createEvidenceCheckJobHandler({
      adapterRegistry: deps.adapterRegistry,
      catalogConfig: deps.config?.catalog,
      tmdbConfig: deps.config?.tmdb,
      tmdbGateway: deps.tmdbGateway,
      evaluateStep2: deps.evaluateStep2,
    }),
    [SEED_EVIDENCE_CHECK_JOB_TYPE]: createSeedEvidenceCheckJobHandler({
      adapterRegistry: deps.adapterRegistry,
      catalogConfig: deps.config?.catalog,
      tmdbConfig: deps.config?.tmdb,
      tmdbGateway: deps.tmdbGateway,
      evaluateStep2: deps.evaluateStep2,
    }),
    [INVALIDATION_RECHECK_JOB_TYPE]: createInvalidationRecheckJobHandler({
      adapterRegistry: deps.adapterRegistry,
      tmdbConfig: deps.config?.catalog?.tmdb ?? deps.config?.tmdb,
      tmdbGateway: deps.config?.catalog?.tmdbGateway ?? deps.tmdbGateway,
    }),
    [AVAILABILITY_REFRESH_JOB_TYPE]: createAvailabilityRefreshJobHandler({
      adapterRegistry: deps.adapterRegistry,
    }),
    [REVIEW_RULES_RECHECK_JOB_TYPE]: createReviewRulesRecheckJobHandler({
      adapterRegistry: deps.adapterRegistry,
      tmdbConfig: deps.config?.catalog?.tmdb ?? deps.config?.tmdb,
      tmdbGateway: deps.config?.catalog?.tmdbGateway ?? deps.tmdbGateway,
    }),
    [CATALOG_SEASON_RECHECK_JOB_TYPE]: createCatalogSeasonRecheckJobHandler({
      catalogConfig: deps.config?.catalog,
      tmdbConfig: deps.config?.catalog?.tmdb ?? deps.config?.tmdb,
      tmdbGateway: deps.config?.catalog?.tmdbGateway ?? deps.tmdbGateway,
    }),
    [TMDB_SYNC_JOB_TYPE]: createTmdbSyncJobHandler({
      tmdbConfig: deps.config?.tmdb,
      tmdbGateway: deps.tmdbGateway,
    }),
    [TMDB_DAILY_EXPORTS_JOB_TYPE]: createTmdbDailyExportsJobHandler({
      exportBaseUrl: deps.config?.tmdbExportsBaseUrl,
    }),
    [EXPLORATION_JOB_TYPE]: createExplorationJobHandler({
      adapterRegistry: deps.adapterRegistry,
      catalogConfig: deps.config?.catalog,
      tmdbConfig: deps.config?.tmdb,
      tmdbGateway: deps.tmdbGateway,
      config: explorationConfig,
      executor:
        deps.explorationExecutor ??
        createExplorationAgentExecutor({
          adapterRegistry: deps.adapterRegistry,
          ...deps.config?.explorationAgent,
        }),
      catalogVerifier: deps.explorationCatalogVerifier,
    }),
    [REVIEW_AGENT_JOB_TYPE]: createReviewAgentJobHandler({
      adapterRegistry: deps.adapterRegistry,
      catalogConfig: deps.config?.catalog,
      tmdbConfig: deps.config?.tmdb,
      tmdbGateway: deps.tmdbGateway,
      dailyTokenBudget: deps.config?.exploration?.dailyTokenBudget,
      ...deps.config?.reviewAgent,
    }),
    ...deps.handlers,
  };

  async function execute(currentJob: BackgroundJob, message?: JobQueueMessage) {
    const { id, jobType, leaseGeneration, payload, leaseExpiresAt, attempts, maxAttempts } =
      currentJob;
    const job = { id, jobType, leaseGeneration, payload, leaseExpiresAt };
    const exhausted = attempts >= maxAttempts;
    try {
      const outcome = await inJobPhase("handler", () =>
        handlers[jobType]!({
          db: deps.db,
          outbound: deps.outbound,
          job,
          now: resolveNow(deps.now),
        }),
      );
      const now = resolveNow(deps.now);
      if (outcome.status === "completed") {
        const result = await inJobPhase("commit", () =>
          completeJobWithFencing(deps.db, {
            jobId: id,
            leaseGeneration,
            result: outcome.result,
            now,
            lockFirst: outcome.lockFirst,
            onCommit: outcome.onCommit,
          }),
        );
        return result.applied ? "completed" : "discarded";
      }
      if (outcome.status === "retry" && !exhausted) {
        const result = await writeBackJob(
          job,
          {
            action: "reschedule",
            runAfter: (
              outcome.runAfter ?? new Date(now.getTime() + (outcome.delayMs ?? defaultRetryDelayMs))
            ).toISOString(),
            errorMessage: outcome.errorMessage,
          },
          now,
        );
        return result.applied ? "rescheduled" : "discarded";
      }
      const result = await writeBackJob(
        job,
        { action: "fail", errorMessage: outcome.errorMessage },
        now,
      );
      return result.applied ? "failed" : "discarded";
    } catch (error) {
      // A lock wait that hit its lock_timeout (55P03, e.g. the evidence decision's, #242) is
      // expected contention: the transaction rolled back and the retry normally takes the lock.
      // Log it as a warning while the job will be rescheduled, so it raises no alert; the run
      // that exhausts the job's attempts still logs job_execution_failed. The stored message
      // keeps the SQLSTATE so failure counts can tell contention from real failures.
      const lockContention = isLockNotAvailableError(error);
      if (lockContention && !exhausted) {
        logJobEvent(
          deps.tracing,
          "warn",
          "job_lock_contention_rescheduled",
          job.id,
          job.jobType,
          error,
        );
      } else {
        logJobError("job_execution_failed", job.id, job.jobType, error);
      }
      const rawErrorMessage = error instanceof Error ? error.message : String(error);
      const errorMessage = lockContention
        ? `${LOCK_CONTENTION_ERROR_PREFIX}${rawErrorMessage}`
        : rawErrorMessage;
      const errorNow = resolveNow(deps.now);

      const recorded = await recordJobError(
        job,
        exhausted
          ? { action: "fail", errorMessage }
          : {
              action: "reschedule",
              runAfter: new Date(errorNow.getTime() + defaultRetryDelayMs).toISOString(),
              errorMessage,
            },
        errorNow,
        message,
      );

      if (recorded === "applied") return exhausted ? "failed" : "rescheduled";
      if (recorded === "stale") return "discarded";
      if (recorded === "queued") return "writeBackQueued";
      return "errorUnrecorded";
    }
  }

  return {
    execute,
    executionLeaseMs,
    explorationConfig,
    renewDemandLeases,
    handlers,
    writeBackJob,
    dispatchLeaseDurationMs,
    logJobError,
  };
}

export function createAgentRunner(deps: RunnerDeps) {
  const { execute, executionLeaseMs, renewDemandLeases } = createJobRunner(deps);
  return async (jobType: AgentJobType) => {
    const now = resolveNow(deps.now);
    const [job] = await claimDueJobs(deps.db, {
      now,
      batchSize: 1,
      jobTypes: [jobType],
      leaseDurationMs: executionLeaseMs(jobType),
      onClaimed: (trx, jobs) => renewDemandLeases(trx, jobs, now),
    });
    if (!job) return null;
    return { jobId: job.id, jobType, outcome: await execute(job) };
  };
}

async function hasDuePendingExploration(db: Db, now: Date) {
  const pending = await db
    .selectFrom("background_jobs")
    .select("id")
    .where("job_type", "=", EXPLORATION_JOB_TYPE)
    .where("status", "=", "pending")
    .where("run_after", "<=", now)
    .limit(1)
    .executeTakeFirst();
  return pending !== undefined;
}

export function createBackgroundWorker(deps: BackgroundWorkerDeps): BackgroundWorker {
  const batchSize = deps.config?.batchSize ?? DEFAULT_JOB_BATCH_SIZE;
  const {
    execute,
    executionLeaseMs,
    explorationConfig,
    renewDemandLeases,
    handlers,
    writeBackJob,
    dispatchLeaseDurationMs,
    logJobError,
  } = createJobRunner(deps, deps.queue);
  const dispatchFailureRetryDelayMs = deps.config?.dispatchFailureRetryDelayMs ?? 0;
  // Every job's lease restarts on delivery (#284). Before that only these did; their messages
  // without a dispatch deadline are dispatched again, while older ones of other types run under
  // the lease they were claimed with.
  const sessionJobTypes = new Set<string>([EXPLORATION_JOB_TYPE, REVIEW_AGENT_JOB_TYPE]);
  async function runScheduledStep(event: string, jobType: string, step: () => Promise<unknown>) {
    try {
      await step();
    } catch (error) {
      logJobError(event, null, jobType, error);
    }
  }

  return {
    async scheduled(controller) {
      const now = resolveScheduledNow(controller, deps.now);
      const shouldCheckTmdbSync =
        deps.config?.enableDailyTmdbSync !== false &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(TMDB_SYNC_JOB_TYPE));

      if (shouldCheckTmdbSync) {
        await runScheduledStep("tmdb_sync_schedule_failed", TMDB_SYNC_JOB_TYPE, () =>
          enqueueTmdbDailySyncIfDue(deps.db, { now }),
        );
      }

      const shouldCheckTmdbDailyExports =
        deps.config?.enableDailyTmdbExportsSync === true &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(TMDB_DAILY_EXPORTS_JOB_TYPE));

      if (shouldCheckTmdbDailyExports) {
        await runScheduledStep("tmdb_exports_schedule_failed", TMDB_DAILY_EXPORTS_JOB_TYPE, () =>
          enqueueTmdbDailyExportsIfDue(deps.db, { now }),
        );
      }

      // Segments TMDB sync flagged only because their airing season grew: clear those whose
      // positions the growth left as they were (#514). A quarter-hourly batch, ahead of the catalog
      // merge requeue on minute 3, so the merges it unblocks see the cleared positions.
      if (
        now.getUTCMinutes() % 15 === 3 &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(TMDB_SYNC_JOB_TYPE))
      ) {
        await runScheduledStep("grown_season_segment_flags_failed", TMDB_SYNC_JOB_TYPE, () =>
          clearGrownSeasonSegmentFlags(deps.db, { now }),
        );
      }

      const shouldScheduleExploration =
        deps.config?.enableExplorationScheduling !== false &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(EXPLORATION_JOB_TYPE));

      if (shouldScheduleExploration) {
        // Media known only from Douban or Bangumi still need their TMDB ID found.
        await runScheduledStep("tmdb_lookup_schedule_failed", EXPLORATION_JOB_TYPE, () =>
          enqueueTmdbLookupDemands(deps.db, { now }),
        );
        // Catalog demands that fell into not_found under older merge and season-placement rules:
        // once per CATALOG_MERGE_RULES_VERSION, make them due again, one batch an hour (#493).
        if (now.getUTCMinutes() === 3) {
          await runScheduledStep("catalog_merge_rules_requeue_failed", EXPLORATION_JOB_TYPE, () =>
            requeueCatalogDemandsForMergeRules(deps.db, { now }),
          );
        }
        await runScheduledStep("exploration_schedule_failed", EXPLORATION_JOB_TYPE, async () => {
          if (
            deps.config?.dockerAgentJobs?.includes(EXPLORATION_JOB_TYPE) &&
            (await hasDuePendingExploration(deps.db, now))
          )
            return;
          await scheduleExplorationJobs(deps.db, {
            now,
            config: explorationConfig,
            adapterRegistry: deps.adapterRegistry,
          });
        });
      }

      if (!deps.config?.jobTypes || deps.config.jobTypes.includes(EVIDENCE_CHECK_JOB_TYPE)) {
        await runScheduledStep("evidence_sweep_failed", EVIDENCE_CHECK_JOB_TYPE, () =>
          enqueuePendingEvidenceChecks(deps.db, { now }),
        );
      }

      // A seed check that gave up on an outage runs again a day later.
      if (!deps.config?.jobTypes || deps.config.jobTypes.includes(SEED_EVIDENCE_CHECK_JOB_TYPE)) {
        await runScheduledStep("seed_retry_sweep_failed", SEED_EVIDENCE_CHECK_JOB_TYPE, () =>
          retryFailedSeedEvidenceChecks(deps.db, { now }),
        );
      }

      // Every needs_review request gets decided: queue reviews for any without an active job.
      if (!deps.config?.jobTypes || deps.config.jobTypes.includes(REVIEW_AGENT_JOB_TYPE)) {
        await runScheduledStep("review_sweep_failed", REVIEW_AGENT_JOB_TYPE, () =>
          enqueuePendingReviews(deps.db, { now }),
        );
      }

      // Film pages with only trailers so far: read them again so they turn to the feature (#240).
      // Airing series pages mapped as a whole: refresh how many episodes their bar shows (#365).
      // Every quarter hour is enough for a daily re-read and keeps the sweep's scan rare.
      if (
        now.getUTCMinutes() % 15 === 0 &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(AVAILABILITY_REFRESH_JOB_TYPE))
      ) {
        await runScheduledStep(
          "availability_refresh_sweep_failed",
          AVAILABILITY_REFRESH_JOB_TYPE,
          () => enqueueAvailabilityRefreshes(deps.db, { now }),
        );
      }

      // Confirmed platform associations approved under older review rules: check each once against
      // the current rules version and take down those the rules now reject (#296). One batch per
      // quarter hour, off the availability sweep's minute, keeps the platform reads spread out.
      if (
        now.getUTCMinutes() % 15 === 7 &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(REVIEW_RULES_RECHECK_JOB_TYPE))
      ) {
        await runScheduledStep(
          "review_rules_recheck_sweep_failed",
          REVIEW_RULES_RECHECK_JOB_TYPE,
          () => enqueueReviewRulesRechecks(deps.db, { now }),
        );
      }

      // Douban/Bangumi entries older code left on the wrong season (their own season 1 on a series,
      // #306): check each once per rules version and move those that fit one season (#309). Off
      // the other sweeps' minutes; the set is small, so it drains within hours.
      if (
        now.getUTCMinutes() % 15 === 11 &&
        (!deps.config?.jobTypes || deps.config.jobTypes.includes(CATALOG_SEASON_RECHECK_JOB_TYPE))
      ) {
        await runScheduledStep(
          "catalog_season_recheck_sweep_failed",
          CATALOG_SEASON_RECHECK_JOB_TYPE,
          () => enqueueCatalogSeasonRechecks(deps.db, { now }),
        );
      }

      // A claim only leases the job until its message is delivered; delivery starts its own lease.
      const claimedJobs = await claimDueJobs(deps.db, {
        now,
        batchSize,
        leaseDurationMs: dispatchLeaseDurationMs,
        jobTypes: deps.config?.jobTypes,
        defer: { jobTypes: deps.config?.dockerAgentJobs ?? [], delayMs: 15 * 60_000 },
        onClaimed: (trx, jobs) => renewDemandLeases(trx, jobs, now),
      });

      let dispatched = 0;
      let dispatchFailed = 0;

      for (const job of claimedJobs) {
        const message: JobQueueMessage = {
          jobId: job.id,
          jobType: job.jobType,
          leaseGeneration: job.leaseGeneration,
          payload: job.payload,
          ...(job.leaseExpiresAt
            ? { dispatchLeaseExpiresAt: job.leaseExpiresAt.toISOString() }
            : {}),
        };
        try {
          await deps.queue.send(message);
          dispatched += 1;
        } catch (error) {
          logJobError("job_dispatch_failed", job.id, job.jobType, error);
          dispatchFailed += 1;
          try {
            await releaseLeaseOnDispatchFailure(deps.db, {
              jobId: job.id,
              leaseGeneration: job.leaseGeneration,
              dispatchLeaseExpiresAt: message.dispatchLeaseExpiresAt,
              retryAt: new Date(now.getTime() + dispatchFailureRetryDelayMs),
              now,
            });
          } catch (error) {
            logJobError("dispatch_lease_release_failed", job.id, job.jobType, error);
          }
        }
      }

      if (shouldScheduleExploration) {
        await runScheduledStep("duplicate_convergence_failed", EXPLORATION_JOB_TYPE, () =>
          convergeDuplicateMedia(deps.db, {
            now,
            outbound: deps.outbound,
            catalogConfig: deps.config?.catalog,
            tmdbConfig: deps.config?.tmdb,
            tmdbGateway: deps.tmdbGateway,
          }),
        );
      }

      return {
        claimed: claimedJobs.length,
        dispatched,
        dispatchFailed,
      };
    },

    async queue(batch) {
      const summary: QueueBatchSummary = {
        processed: 0,
        completed: 0,
        discarded: 0,
        rescheduled: 0,
        failed: 0,
        retriedInQueue: 0,
        writeBackQueued: 0,
        errorUnrecorded: 0,
      };

      for (const msg of batch.messages) {
        summary.processed += 1;

        if (!isValidJobQueueMessage(msg.body)) {
          summary.discarded += 1;
          msg.ack();
          continue;
        }

        const body = msg.body;

        if (body.writeBack) {
          // Only records the failure the original delivery could not write; the run is over.
          try {
            const result = await writeBackJob(
              { id: body.jobId, jobType: body.jobType, leaseGeneration: body.leaseGeneration },
              body.writeBack,
              resolveNow(deps.now),
            );
            if (!result.applied) {
              summary.discarded += 1;
            } else if (body.writeBack.action === "fail") {
              summary.failed += 1;
            } else {
              summary.rescheduled += 1;
            }
            msg.ack();
          } catch (error) {
            logJobError("job_write_back_failed", body.jobId, body.jobType, error);
            summary.retriedInQueue += 1;
            msg.retry({ delaySeconds: WRITE_BACK_DELAY_SECONDS });
          }
          continue;
        }

        let currentJob;
        try {
          const deliveredAt = resolveNow(deps.now);
          currentJob =
            body.dispatchLeaseExpiresAt === undefined && !sessionJobTypes.has(body.jobType)
              ? await getJobById(deps.db, body.jobId)
              : await startLeasedJob(
                  deps.db,
                  body,
                  deliveredAt,
                  executionLeaseMs(body.jobType),
                  (trx, job) => renewDemandLeases(trx, [job], deliveredAt),
                );
        } catch (error) {
          logJobError("job_read_failed", body.jobId, body.jobType, error);
          summary.retriedInQueue += 1;
          msg.retry();
          continue;
        }

        if (
          !currentJob ||
          currentJob.jobType !== body.jobType ||
          currentJob.status !== "leased" ||
          currentJob.leaseGeneration !== body.leaseGeneration
        ) {
          summary.discarded += 1;
          msg.ack();
          continue;
        }

        const handler = handlers[body.jobType];
        if (!handler) {
          try {
            const failResult = await failJobWithFencing(deps.db, {
              jobId: body.jobId,
              leaseGeneration: body.leaseGeneration,
              errorMessage: `No handler registered for job type "${body.jobType}"`,
              now: resolveNow(deps.now),
            });
            if (failResult.applied) {
              summary.failed += 1;
            } else {
              summary.discarded += 1;
            }
            msg.ack();
          } catch (error) {
            logJobError("unhandled_job_write_failed", body.jobId, body.jobType, error);
            summary.retriedInQueue += 1;
            msg.retry();
          }
          continue;
        }

        const outcome = await execute(currentJob, body);
        summary[outcome] += 1;
        msg.ack();
      }

      return summary;
    },
  };
}
