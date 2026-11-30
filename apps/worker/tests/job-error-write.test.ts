import type { Message, MessageBatch } from "@cloudflare/workers-types";
import {
  createFakeOutboundClient,
  enqueueJob,
  EXPLORATION_JOB_TYPE,
  getJobById,
  inJobPhase,
  type JobQueueMessage,
} from "@media-ref/core";
import { createDb, type Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import type { KyselyPlugin } from "kysely";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createBackgroundWorker, WRITE_BACK_DELAY_SECONDS } from "../src/index.ts";

interface Tracked {
  acked: boolean;
  retried: boolean;
  retryDelaySeconds?: number;
}

function deliver(body: JobQueueMessage): {
  batch: MessageBatch<JobQueueMessage>;
  tracked: Tracked;
} {
  const tracked: Tracked = { acked: false, retried: false };
  const message: Message<JobQueueMessage> = {
    id: `msg-${body.jobId}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {
      tracked.acked = true;
    },
    retry(options) {
      tracked.retried = true;
      tracked.retryDelaySeconds = options?.delaySeconds;
    },
  };
  return {
    tracked,
    batch: {
      queue: "media-ref-jobs",
      messages: [message],
      metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
      ackAll() {},
      retryAll() {},
    },
  };
}

// A connection error without a SQLSTATE, as node-pg throws when Hyperdrive drops the socket.
function connectionLost(): Error {
  return new Error("Connection terminated unexpectedly");
}

// Fails every query while `down.value` is set, like a pool whose connections are broken.
function flaky(db: Db, down: { value: boolean }): Db {
  const plugin: KyselyPlugin = {
    transformQuery(args) {
      if (down.value) throw connectionLost();
      return args.node;
    },
    async transformResult(args) {
      return args.result;
    },
  };
  return db.withPlugin(plugin);
}

function systemError(): Error {
  return Object.assign(new Error("could not read block: private detail"), { code: "58000" });
}

describe("recording a failed run when the database write fails (#221, #222)", () => {
  const handles: TestDbHandle[] = [];
  const opened: Db[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (opened.length > 0) await opened.pop()?.destroy();
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(options: { maxAttempts: number; freshConnectionWorks: boolean }) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const now = new Date("2026-11-30T14:40:00Z");
    const down = { value: false };
    const media = await testDb.writeDb
      .insertInto("media")
      .values({ type: "movie", baseline: "tmdb", title: "Write failure" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const demand = await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        namespace_group: "platform",
        next_eligible_at: now,
        status: "leased",
        lease_generation: 1,
        lease_expires_at: new Date(now.getTime() + 60 * 60_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { job } = await enqueueJob(testDb.writeDb, {
      jobType: EXPLORATION_JOB_TYPE,
      runAfter: now,
      maxAttempts: options.maxAttempts,
      payload: {
        demandId: demand.id,
        mediaId: media.id,
        externalKey: null,
        season: null,
        namespaceGroup: "platform",
        targetNamespaces: ["bilibili"],
        demandLeaseGeneration: 1,
      },
    });
    const emitted: Array<{ message: JobQueueMessage; delaySeconds?: number }> = [];
    let runs = 0;
    const worker = createBackgroundWorker({
      db: flaky(testDb.writeDb, down),
      openDb: () => {
        const db = createDb(testDb.connectionString, { max: 1 });
        opened.push(db);
        return options.freshConnectionWorks ? db : flaky(db, down);
      },
      outbound: createFakeOutboundClient(),
      now: () => now,
      config: {
        jobTypes: [EXPLORATION_JOB_TYPE],
        enableExplorationScheduling: false,
        errorWriteRetryDelayMs: 0,
      },
      queue: {
        async send(message, sendOptions) {
          emitted.push({ message, delaySeconds: sendOptions?.delaySeconds });
        },
      },
      handlers: {
        async exploration() {
          runs += 1;
          // The pool breaks while the run fails: the error write on it fails as well.
          down.value = true;
          await inJobPhase("explore", () => Promise.reject(systemError()));
          return { status: "completed" };
        },
      },
    });
    await worker.scheduled();
    expect(emitted).toHaveLength(1);
    const dispatch = emitted.shift()!.message;
    return { testDb, worker, down, dispatch, emitted, job, demandId: demand.id, runs: () => runs };
  }

  test("retries the write on a new connection, and the dispatch's redelivery does not run again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { testDb, worker, down, dispatch, emitted, job, runs } = await setup({
      maxAttempts: 3,
      freshConnectionWorks: true,
    });

    const first = deliver(dispatch);
    const summary = await worker.queue(first.batch);
    expect(summary).toMatchObject({ rescheduled: 1, writeBackQueued: 0, retriedInQueue: 0 });
    expect(first.tracked).toMatchObject({ acked: true, retried: false });
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      errorMessage: "could not read block: private detail",
    });
    expect(emitted).toEqual([]);
    expect(logged.mock.calls.map(([entry]) => entry)).toEqual([
      {
        event: "job_execution_failed",
        jobId: job.id,
        jobType: EXPLORATION_JOB_TYPE,
        phase: "handler.explore",
        error: "job_execution_failed (exploration @ handler.explore): Operation failed (58000)",
      },
      {
        event: "job_error_write_failed",
        jobId: job.id,
        jobType: EXPLORATION_JOB_TYPE,
        phase: "reschedule",
        error: "job_error_write_failed (exploration @ reschedule): Operation failed",
      },
    ]);

    down.value = false;
    expect((await worker.queue(deliver(dispatch).batch)).discarded).toBe(1);
    expect(runs()).toBe(1);
  });

  test("queues the write when no connection works; only that message records it, once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { testDb, worker, down, dispatch, emitted, job, demandId, runs } = await setup({
      maxAttempts: 1,
      freshConnectionWorks: false,
    });

    const first = deliver(dispatch);
    expect(await worker.queue(first.batch)).toMatchObject({ writeBackQueued: 1, failed: 0 });
    expect(first.tracked).toMatchObject({ acked: true, retried: false });
    expect(emitted).toHaveLength(1);
    const { message: writeBack, delaySeconds } = emitted[0]!;
    expect(delaySeconds).toBe(WRITE_BACK_DELAY_SECONDS);
    expect(writeBack).toMatchObject({
      jobId: job.id,
      leaseGeneration: dispatch.leaseGeneration,
      writeBack: { action: "fail", errorMessage: "could not read block: private detail" },
    });

    // The original dispatch, redelivered, is fenced out and does not run the handler again.
    down.value = false;
    expect((await worker.queue(deliver(dispatch).batch)).discarded).toBe(1);
    expect(runs()).toBe(1);

    // The write-back retries while the database is still down.
    down.value = true;
    const blocked = deliver(writeBack);
    expect((await worker.queue(blocked.batch)).retriedInQueue).toBe(1);
    expect(blocked.tracked).toMatchObject({
      retried: true,
      retryDelaySeconds: WRITE_BACK_DELAY_SECONDS,
    });

    down.value = false;
    expect((await worker.queue(deliver(writeBack).batch)).failed).toBe(1);
    expect(runs()).toBe(1);
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "failed",
      errorMessage: "could not read block: private detail",
    });
    // Failing the job released its demand in the same transaction.
    expect(
      await testDb.readDb
        .selectFrom("demands")
        .select(["status", "lease_expires_at"])
        .where("id", "=", demandId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "open", lease_expires_at: null });

    // A duplicate write-back is fenced too.
    expect((await worker.queue(deliver(writeBack).batch)).discarded).toBe(1);
  });

  test("a write-back that arrives after cron reclaimed the job changes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { testDb, worker, down, dispatch, emitted, job } = await setup({
      maxAttempts: 3,
      freshConnectionWorks: false,
    });
    await worker.queue(deliver(dispatch).batch);
    const writeBack = emitted.shift()!.message;
    expect(writeBack.writeBack?.action).toBe("reschedule");
    down.value = false;

    // Meanwhile the execution lease expired and cron leased the job again.
    await testDb.writeDb
      .updateTable("background_jobs")
      .set({ lease_generation: dispatch.leaseGeneration + 1 })
      .where("id", "=", job.id)
      .execute();
    expect((await worker.queue(deliver(writeBack).batch)).discarded).toBe(1);
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "leased",
      errorMessage: null,
    });
  });
});
