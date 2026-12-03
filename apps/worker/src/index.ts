import type {
  Ai,
  ExecutionContext,
  Hyperdrive,
  MessageBatch,
  Queue,
  ScheduledController,
} from "@cloudflare/workers-types";
import {
  createLiveOutboundClient,
  DEFAULT_AI_MODEL,
  DEFAULT_AI_PROVIDER,
  DEFAULT_EXPLORATION_BATCH_SIZE,
  DEFAULT_EXPLORATION_DAILY_BUDGET,
  DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET,
  DEFAULT_EXPLORATION_LEASE_DURATION_MS,
  DEFAULT_EXPLORATION_MAX_DURATION_MS,
  DEFAULT_EXPLORATION_MAX_STEPS,
  DEFAULT_EXPLORATION_MAX_TASK_TOKENS,
  DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
  DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
  DEFAULT_REVIEW_AGENT_MAX_STEPS,
  DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS,
  parseExplorationBackoffSeconds,
  parseOutboundProxyConfig,
  type EgressFetcher,
  type JobQueueMessage,
} from "@media-ref/core";
import {
  createBackgroundWorker,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_JOB_BATCH_SIZE,
  DEFAULT_LEASE_DURATION_MS,
  type BackgroundWorkerConfig,
} from "./worker.ts";
import { createWorkerDb, withInvocationDeadline } from "./invocation.ts";

export {
  createWorkerDb,
  INVOCATION_DEADLINE_EVENT,
  INVOCATION_DEADLINE_MS,
  InvocationDeadlineError,
  WORKER_DB_CONNECTION_TIMEOUT_MS,
  WORKER_DB_QUERY_TIMEOUT_MS,
  withInvocationDeadline,
  workerDbOptions,
} from "./invocation.ts";

export {
  createBackgroundWorker,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_ERROR_WRITE_RETRY_DELAY_MS,
  DEFAULT_JOB_BATCH_SIZE,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_RETRY_DELAY_MS,
  WRITE_BACK_DELAY_SECONDS,
  type BackgroundWorker,
  type BackgroundWorkerConfig,
  type BackgroundWorkerDeps,
  type QueueBatchSummary,
  type ScheduledRunSummary,
} from "./worker.ts";

export interface BackgroundWorkerEnv {
  HYPERDRIVE_WRITE: Hyperdrive;
  JOBS_QUEUE: Queue<JobQueueMessage>;
  AI?: Ai;
  AI_GATEWAY_ID?: string;
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  // magpie's gateway key: model calls and web search go to magpie through HK when set.
  MAGPIE_GATEWAY_KEY?: string;
  // tokens.ci API token: the agent's model usage is submitted there as pi, device MediaRef.
  TOKENS_API_TOKEN?: string;
  OUTBOUND_PROXY_CONFIG?: string;
  // Workers VPC service: the greencloud-hk egress relay.
  HK?: EgressFetcher;
  JOB_BATCH_SIZE?: string;
  JOB_LEASE_DURATION_MS?: string;
  EXPLORATION_DAILY_BUDGET?: string;
  EXPLORATION_BATCH_SIZE?: string;
  EXPLORATION_LEASE_DURATION_MS?: string;
  EXPLORATION_BACKOFF_SECONDS?: string;
  EXPLORATION_MAX_STEPS?: string;
  // Also sets the session budget used to size the exploration job lease.
  EXPLORATION_MAX_DURATION_MS?: string;
  EXPLORATION_MAX_TASK_TOKENS?: string;
  EXPLORATION_DAILY_TOKEN_BUDGET?: string;
  // Review agent (ADR 0003): reviews per UTC day ("0" turns it off) and per-review limits.
  REVIEW_AGENT_DAILY_BUDGET?: string;
  REVIEW_AGENT_MAX_STEPS?: string;
  REVIEW_AGENT_MAX_DURATION_MS?: string;
  REVIEW_AGENT_MAX_TASK_TOKENS?: string;
  TMDB_ACCESS_TOKEN?: string;
  TMDB_API_KEY?: string;
  TMDB_API_BASE_URL?: string;
  TMDB_EXPORTS_BASE_URL?: string;
  ENABLE_DAILY_TMDB_EXPORTS_SYNC?: string;
  TVDB_BEARER_TOKEN?: string;
  TVDB_API_BASE_URL?: string;
  DOUBAN_API_BASE_URL?: string;
  BANGUMI_API_BASE_URL?: string;
  IMDB_API_BASE_URL?: string;
  TRAKT_CLIENT_ID?: string;
  TRAKT_API_BASE_URL?: string;
}

function parseOptionalString(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseWorkerConfig(env: BackgroundWorkerEnv): BackgroundWorkerConfig {
  const gatewayId = parseOptionalString(env.AI_GATEWAY_ID);
  const model = {
    ...(gatewayId ? { gatewayId } : {}),
    provider: parseOptionalString(env.AI_PROVIDER) ?? DEFAULT_AI_PROVIDER,
    model: parseOptionalString(env.AI_MODEL) ?? DEFAULT_AI_MODEL,
    tokensApiToken: parseOptionalString(env.TOKENS_API_TOKEN),
  };
  const tmdb = {
    accessToken: env.TMDB_ACCESS_TOKEN,
    apiKey: env.TMDB_API_KEY,
    apiBaseUrl: env.TMDB_API_BASE_URL,
    traktClientId: env.TRAKT_CLIENT_ID,
    traktApiBaseUrl: env.TRAKT_API_BASE_URL,
    // The catalog gateway falls back to this, so it bounds every catalog request too.
    timeoutMs: DEFAULT_CATALOG_TIMEOUT_MS,
  };
  return {
    batchSize: parsePositiveInt(env.JOB_BATCH_SIZE, DEFAULT_JOB_BATCH_SIZE),
    leaseDurationMs: parsePositiveInt(env.JOB_LEASE_DURATION_MS, DEFAULT_LEASE_DURATION_MS),
    enableDailyTmdbExportsSync: env.ENABLE_DAILY_TMDB_EXPORTS_SYNC !== "false",
    tmdbExportsBaseUrl: parseOptionalString(env.TMDB_EXPORTS_BASE_URL),
    exploration: {
      dailyBudget: parseNonNegativeInt(
        env.EXPLORATION_DAILY_BUDGET,
        DEFAULT_EXPLORATION_DAILY_BUDGET,
      ),
      dailyTokenBudget: parseNonNegativeInt(
        env.EXPLORATION_DAILY_TOKEN_BUDGET,
        DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET,
      ),
      batchSize: parsePositiveInt(env.EXPLORATION_BATCH_SIZE, DEFAULT_EXPLORATION_BATCH_SIZE),
      leaseDurationMs: parsePositiveInt(
        env.EXPLORATION_LEASE_DURATION_MS,
        DEFAULT_EXPLORATION_LEASE_DURATION_MS,
      ),
      notFoundBackoffSeconds: parseExplorationBackoffSeconds(
        env.EXPLORATION_BACKOFF_SECONDS,
        DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
      ),
    },
    explorationAgent: {
      ...model,
      maxSteps: parsePositiveInt(env.EXPLORATION_MAX_STEPS, DEFAULT_EXPLORATION_MAX_STEPS),
      maxDurationMs: parsePositiveInt(
        env.EXPLORATION_MAX_DURATION_MS,
        DEFAULT_EXPLORATION_MAX_DURATION_MS,
      ),
      maxTaskTokens: parsePositiveInt(
        env.EXPLORATION_MAX_TASK_TOKENS,
        DEFAULT_EXPLORATION_MAX_TASK_TOKENS,
      ),
    },
    reviewAgent: {
      ...model,
      dailyBudget: parseNonNegativeInt(env.REVIEW_AGENT_DAILY_BUDGET, 0),
      maxSteps: parsePositiveInt(env.REVIEW_AGENT_MAX_STEPS, DEFAULT_REVIEW_AGENT_MAX_STEPS),
      maxDurationMs: parsePositiveInt(
        env.REVIEW_AGENT_MAX_DURATION_MS,
        DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
      ),
      maxTaskTokens: parsePositiveInt(
        env.REVIEW_AGENT_MAX_TASK_TOKENS,
        DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS,
      ),
    },
    tmdb,
    catalog: {
      tmdb,
      tvdbBearerToken: parseOptionalString(env.TVDB_BEARER_TOKEN),
      tvdbApiBaseUrl: parseOptionalString(env.TVDB_API_BASE_URL),
      doubanApiBaseUrl: parseOptionalString(env.DOUBAN_API_BASE_URL),
      bangumiApiBaseUrl: parseOptionalString(env.BANGUMI_API_BASE_URL),
      imdbApiBaseUrl: parseOptionalString(env.IMDB_API_BASE_URL),
      traktClientId: parseOptionalString(env.TRAKT_CLIENT_ID),
      traktApiBaseUrl: parseOptionalString(env.TRAKT_API_BASE_URL),
    },
  };
}

function createWorkerOutboundClient(env: BackgroundWorkerEnv) {
  const magpieKey = parseOptionalString(env.MAGPIE_GATEWAY_KEY);
  return createLiveOutboundClient({
    proxyConfig: parseOutboundProxyConfig(env.OUTBOUND_PROXY_CONFIG),
    egressFetcher: env.HK,
    ...(magpieKey && env.HK ? { magpie: { fetcher: env.HK, apiKey: magpieKey } } : {}),
    aiBinding: env.AI,
    aiGatewayId: parseOptionalString(env.AI_GATEWAY_ID),
    aiProvider: parseOptionalString(env.AI_PROVIDER) ?? DEFAULT_AI_PROVIDER,
    aiModel: parseOptionalString(env.AI_MODEL) ?? DEFAULT_AI_MODEL,
  });
}

// Names the job in a deadline error; with max_batch_size 1 a batch is one job.
function describeBatch(batch: MessageBatch<JobQueueMessage>): {
  jobId: string | null;
  jobType: string;
} {
  const body: Partial<JobQueueMessage> | undefined =
    batch.messages.length === 1 ? batch.messages[0]?.body : undefined;
  return typeof body?.jobType === "string"
    ? { jobId: typeof body.jobId === "string" ? body.jobId : null, jobType: body.jobType }
    : { jobId: null, jobType: "queue_batch" };
}

const worker = {
  // HTTP is not a job entrypoint. A request that still reaches the script (a
  // Version URL, a stray route) must get a response; otherwise the runtime throws
  // "Handler does not export a fetch() function." Do not open the database or read env.
  async fetch(
    _request: Request,
    _env: BackgroundWorkerEnv,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    return new Response(null, { status: 404 });
  },

  async scheduled(
    controller: ScheduledController,
    env: BackgroundWorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const db = createWorkerDb(env.HYPERDRIVE_WRITE.connectionString, 5);
    const instance = createBackgroundWorker({
      db,
      outbound: createWorkerOutboundClient(env),
      queue: env.JOBS_QUEUE,
      config: parseWorkerConfig(env),
    });

    try {
      const summary = await withInvocationDeadline(() => instance.scheduled(controller, env, ctx), {
        jobId: null,
        jobType: "scheduled",
      });
      console.log({ event: "scheduled_run", ...summary });
    } finally {
      ctx.waitUntil(db.destroy());
    }
  },

  async queue(
    batch: MessageBatch<JobQueueMessage>,
    env: BackgroundWorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const db = createWorkerDb(env.HYPERDRIVE_WRITE.connectionString, 5);
    const instance = createBackgroundWorker({
      db,
      // A failed run is recorded once more on its own connection when the pooled one failed (#222).
      openDb: () => createWorkerDb(env.HYPERDRIVE_WRITE.connectionString, 1),
      outbound: createWorkerOutboundClient(env),
      queue: env.JOBS_QUEUE,
      config: parseWorkerConfig(env),
    });

    try {
      // The deadline error propagates: the runtime retries the messages not yet acked.
      const summary = await withInvocationDeadline(
        () => instance.queue(batch, env, ctx),
        describeBatch(batch),
      );
      console.log({ event: "queue_batch", ...summary });
    } finally {
      ctx.waitUntil(db.destroy());
    }
  },
};

export default worker;
