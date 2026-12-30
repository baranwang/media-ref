import type {
  ExecutionContext,
  Hyperdrive,
  MessageBatch,
  Queue,
  ScheduledController,
} from "@cloudflare/workers-types";
import { tracing } from "cloudflare:workers";
import {
  createLiveOutboundClient,
  DEFAULT_AI_MODEL,
  parseOutboundProxyConfig,
  type EgressFetcher,
  type JobQueueMessage,
} from "@media-ref/core";
import { parseOptionalString, parseWorkerConfig, type JobSettings } from "./config.ts";
import { createBackgroundWorker } from "./worker.ts";
import { createWorkerDb, withInvocationDeadline } from "./invocation.ts";

export { parseWorkerConfig } from "./config.ts";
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

export interface BackgroundWorkerEnv extends JobSettings {
  HYPERDRIVE_WRITE: Hyperdrive;
  JOBS_QUEUE: Queue<JobQueueMessage>;
  // magpie's gateway key: model calls and web search go to magpie through HK when set.
  MAGPIE_GATEWAY_KEY?: string;
  OUTBOUND_PROXY_CONFIG?: string;
  // Workers VPC service: the greencloud-hk egress relay.
  HK?: EgressFetcher;
}

function createWorkerOutboundClient(env: BackgroundWorkerEnv) {
  const magpieKey = parseOptionalString(env.MAGPIE_GATEWAY_KEY);
  return createLiveOutboundClient({
    proxyConfig: parseOutboundProxyConfig(env.OUTBOUND_PROXY_CONFIG),
    egressFetcher: env.HK,
    ...(magpieKey && env.HK ? { magpie: { fetcher: env.HK, apiKey: magpieKey } } : {}),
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
      tracing,
      db,
      outbound: createWorkerOutboundClient(env),
      queue: env.JOBS_QUEUE,
      config: parseWorkerConfig(env),
    });

    try {
      const summary = await withInvocationDeadline(() => instance.scheduled(controller, env, ctx), {
        tracing,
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
      tracing,
      db,
      // A failed run is recorded once more on its own connection when the pooled one failed (#222).
      openDb: () => createWorkerDb(env.HYPERDRIVE_WRITE.connectionString, 1),
      outbound: createWorkerOutboundClient(env),
      queue: env.JOBS_QUEUE,
      config: parseWorkerConfig(env),
    });

    try {
      // The deadline error propagates: the runtime retries the messages not yet acked.
      const summary = await withInvocationDeadline(() => instance.queue(batch, env, ctx), {
        ...describeBatch(batch),
        tracing,
      });
      console.log({ event: "queue_batch", ...summary });
    } finally {
      ctx.waitUntil(db.destroy());
    }
  },
};

export default worker;
