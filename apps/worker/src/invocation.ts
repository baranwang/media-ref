import { createDb, type CreateDbOptions, type Db } from "@media-ref/db";
import type { Tracing } from "@cloudflare/workers-types";
import { logJobEvent } from "./worker.ts";

// Bounds on the worker's database I/O (#282). A queue invocation once spent its whole 15-minute
// wall clock on 5 ms of CPU and no log line: it waited on a connection or a query with no limit.
// The server's statement_timeout (30 s) still ends slow statements and lock waits, and the evidence
// decision sets a 10 s lock_timeout; these only catch a connection or reply that never arrives.
// One minute sits above both, and above a pool-slot wait behind another statement of the same run.
// A failed run's record then retries once on a new connection (#222), so a dead connection costs a
// few minutes of the 15, not all of them.
export const WORKER_DB_CONNECTION_TIMEOUT_MS = 60_000;
export const WORKER_DB_QUERY_TIMEOUT_MS = 60_000;

export function workerDbOptions(max: number): CreateDbOptions {
  return {
    max,
    connectionTimeoutMillis: WORKER_DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMillis: WORKER_DB_QUERY_TIMEOUT_MS,
  };
}

export function createWorkerDb(connectionString: string, max: number): Db {
  return createDb(connectionString, workerDbOptions(max));
}

// A queue or cron invocation ends itself a minute before the platform's 15-minute wall clock, so
// a wait nothing else bounds leaves an error naming the job instead of a silent exceededWallTime.
// tmdb_sync starts no new item after 12 minutes; exploration and review sessions stop earlier.
export const INVOCATION_DEADLINE_MS = 14 * 60_000;
export const INVOCATION_DEADLINE_EVENT = "invocation_deadline_exceeded";

export class InvocationDeadlineError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(jobType: string, deadlineMs: number) {
    super(`${jobType} invocation still running after ${deadlineMs} ms`);
    this.name = "InvocationDeadlineError";
  }
}

export interface InvocationDeadlineOptions {
  tracing?: Tracing;
  deadlineMs?: number;
  jobId: string | null;
  jobType: string;
}

/**
 * Runs an invocation's work, but rejects with InvocationDeadlineError (after logging it) once the
 * deadline passes. For a queue invocation the caller rethrows it, so the runtime retries the
 * messages not yet acked, the same as a failed read of the job.
 */
export async function withInvocationDeadline<T>(
  work: () => Promise<T>,
  options: InvocationDeadlineOptions,
): Promise<T> {
  const deadlineMs = options.deadlineMs ?? INVOCATION_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new InvocationDeadlineError(options.jobType, deadlineMs);
      logJobEvent(
        options.tracing,
        "error",
        INVOCATION_DEADLINE_EVENT,
        options.jobId,
        options.jobType,
        error,
      );
      reject(error);
    }, deadlineMs);
  });
  try {
    return await Promise.race([work(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
