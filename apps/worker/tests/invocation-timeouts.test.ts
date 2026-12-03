import { createServer, type Server, type Socket } from "node:net";
import type { ExecutionContext, Message, MessageBatch } from "@cloudflare/workers-types";
import type { JobQueueMessage } from "@media-ref/core";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import workerDefault, {
  INVOCATION_DEADLINE_EVENT,
  INVOCATION_DEADLINE_MS,
  InvocationDeadlineError,
  WORKER_DB_CONNECTION_TIMEOUT_MS,
  WORKER_DB_QUERY_TIMEOUT_MS,
  withInvocationDeadline,
  workerDbOptions,
  type BackgroundWorkerEnv,
} from "../src/index.ts";

// The server-side statement_timeout (see the evidence decision's lock_timeout in core).
const SERVER_STATEMENT_TIMEOUT_MS = 30_000;
const PLATFORM_WALL_TIME_MS = 15 * 60_000;

// Accepts TCP connections and never answers, like a Hyperdrive connection that hangs (#282).
async function listenSilently(): Promise<{ server: Server; sockets: Set<Socket>; url: string }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no TCP address");
  return { server, sockets, url: `postgres://postgres:postgres@127.0.0.1:${address.port}/x` };
}

function deliver(body: JobQueueMessage) {
  const tracked = { acked: false, retried: false };
  const message: Message<JobQueueMessage> = {
    id: `msg-${body.jobId}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {
      tracked.acked = true;
    },
    retry() {
      tracked.retried = true;
    },
  };
  const batch: MessageBatch<JobQueueMessage> = {
    queue: "media-ref-jobs",
    messages: [message],
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
  return { batch, tracked };
}

describe("worker database timeouts (#282)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test("the worker's pool bounds connections and queries above the server's own limits", () => {
    expect(workerDbOptions(5)).toEqual({
      max: 5,
      connectionTimeoutMillis: WORKER_DB_CONNECTION_TIMEOUT_MS,
      queryTimeoutMillis: WORKER_DB_QUERY_TIMEOUT_MS,
    });
    // The server cancels a slow statement or lock wait first, with its SQLSTATE.
    expect(WORKER_DB_QUERY_TIMEOUT_MS).toBeGreaterThan(SERVER_STATEMENT_TIMEOUT_MS);
    // A failed run can wait on the pooled write and its transaction's rollback, then on a new
    // connection and its query, and still leave time before the deadline.
    expect(
      2 * WORKER_DB_QUERY_TIMEOUT_MS + WORKER_DB_CONNECTION_TIMEOUT_MS + WORKER_DB_QUERY_TIMEOUT_MS,
    ).toBeLessThan(INVOCATION_DEADLINE_MS / 2);
    expect(INVOCATION_DEADLINE_MS).toBeLessThan(PLATFORM_WALL_TIME_MS);
  });

  test("a queue invocation whose database never answers logs job_read_failed and retries", async () => {
    const silent = await listenSilently();
    cleanups.push(async () => {
      for (const socket of silent.sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.server.close(() => resolve()));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const env = {
      HYPERDRIVE_WRITE: { connectionString: silent.url },
      JOBS_QUEUE: { send: async () => {}, sendBatch: async () => {} },
    } as unknown as BackgroundWorkerEnv;
    const { batch, tracked } = deliver({
      jobId: "00000000-0000-4000-8000-000000000282",
      jobType: "evidence_check",
      leaseGeneration: 1,
      payload: {},
    });

    let settled = false;
    const run = workerDefault.queue(batch, env, ctx).finally(() => {
      settled = true;
    });
    // Without a connection timeout this waited until the platform's wall clock (#282).
    for (let elapsed = 0; !settled && elapsed <= WORKER_DB_CONNECTION_TIMEOUT_MS + 5_000;) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1_000);
      elapsed += 1_000;
    }
    await run;
    await Promise.all(pending);

    expect(tracked).toEqual({ acked: false, retried: true });
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "job_read_failed",
        jobId: "00000000-0000-4000-8000-000000000282",
        jobType: "evidence_check",
      }),
    );
  });
});

describe("withInvocationDeadline (#282)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("returns the work's result before the deadline and logs nothing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      withInvocationDeadline(async () => 42, {
        deadlineMs: 1_000,
        jobId: null,
        jobType: "scheduled",
      }),
    ).resolves.toBe(42);
    expect(logged).not.toHaveBeenCalled();
  });

  test("passes the work's own error through", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("boom");
    await expect(
      withInvocationDeadline(() => Promise.reject(failure), {
        deadlineMs: 1_000,
        jobId: null,
        jobType: "scheduled",
      }),
    ).rejects.toBe(failure);
    expect(logged).not.toHaveBeenCalled();
  });

  test("logs the job and rejects when the work outlives the deadline", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = withInvocationDeadline(() => new Promise<never>(() => {}), {
      deadlineMs: 20,
      jobId: "job-282",
      jobType: "evidence_check",
    });
    await expect(run).rejects.toBeInstanceOf(InvocationDeadlineError);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith({
      event: INVOCATION_DEADLINE_EVENT,
      jobId: "job-282",
      jobType: "evidence_check",
      error: `${INVOCATION_DEADLINE_EVENT} (evidence_check): Operation failed (ETIMEDOUT)`,
    });
  });
});
