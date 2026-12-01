import type { Message, MessageBatch } from "@cloudflare/workers-types";
import {
  createFakeOutboundClient,
  enqueueJob,
  getJobById,
  inJobPhase,
  LOCK_CONTENTION_ERROR_PREFIX,
  type JobQueueMessage,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createBackgroundWorker, DEFAULT_RETRY_DELAY_MS } from "../src/index.ts";

const JOB_TYPE = "lock_probe";

function deliver(body: JobQueueMessage): MessageBatch<JobQueueMessage> {
  const message: Message<JobQueueMessage> = {
    id: `msg-${body.jobId}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {},
    retry() {},
  };
  return {
    queue: "media-ref-jobs",
    messages: [message],
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("lock contention in a job run (#242)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(thrown: () => Error) {
    const testDb = await createTestDb();
    handles.push(testDb);
    let now = new Date("2026-12-01T02:49:58Z");
    const { job } = await enqueueJob(testDb.writeDb, {
      jobType: JOB_TYPE,
      runAfter: now,
      maxAttempts: 2,
    });
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound: createFakeOutboundClient(),
      now: () => now,
      config: { jobTypes: [JOB_TYPE], enableExplorationScheduling: false },
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      handlers: {
        async [JOB_TYPE]() {
          return {
            status: "completed",
            onCommit: () =>
              inJobPhase("decide", () => inJobPhase("approve", () => Promise.reject(thrown()))),
          };
        },
      },
    });
    const run = async () => {
      await worker.scheduled();
      expect(emitted).toHaveLength(1);
      await worker.queue(deliver(emitted.shift()!));
      now = new Date(now.getTime() + DEFAULT_RETRY_DELAY_MS);
    };
    return { testDb, job, run };
  }

  test("warns while the job is rescheduled and logs an error once its attempts run out", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { testDb, job, run } = await setup(() =>
      pgError("55P03", "canceling statement due to lock timeout"),
    );

    await run();
    expect(errors).not.toHaveBeenCalled();
    expect(warnings.mock.calls.map(([entry]) => entry)).toEqual([
      {
        event: "job_lock_contention_rescheduled",
        jobId: job.id,
        jobType: JOB_TYPE,
        phase: "commit.decide.approve",
        error:
          "job_lock_contention_rescheduled (lock_probe @ commit.decide.approve): Operation failed (55P03)",
      },
    ]);
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      errorMessage: `${LOCK_CONTENTION_ERROR_PREFIX}canceling statement due to lock timeout`,
    });

    warnings.mockClear();
    await run();
    expect(warnings).not.toHaveBeenCalled();
    expect(errors.mock.calls.map(([entry]) => entry)).toEqual([
      {
        event: "job_execution_failed",
        jobId: job.id,
        jobType: JOB_TYPE,
        phase: "commit.decide.approve",
        error:
          "job_execution_failed (lock_probe @ commit.decide.approve): Operation failed (55P03)",
      },
    ]);
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "failed",
      attempts: 2,
      errorMessage: `${LOCK_CONTENTION_ERROR_PREFIX}canceling statement due to lock timeout`,
    });
  });

  test("other errors stay errors even when the job is rescheduled", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { testDb, job, run } = await setup(() =>
      pgError("57014", "canceling statement due to statement timeout"),
    );

    await run();
    expect(warnings).not.toHaveBeenCalled();
    expect(errors.mock.calls.map(([entry]) => (entry as { event: string }).event)).toEqual([
      "job_execution_failed",
    ]);
    expect(await getJobById(testDb.readDb, job.id)).toMatchObject({
      status: "pending",
      errorMessage: "canceling statement due to statement timeout",
    });
  });
});
