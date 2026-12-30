import {
  claimDueJobs,
  createFakeOutboundClient,
  enqueueJob,
  getJobById,
  recordDemandForRead,
  type JobQueueMessage,
} from "@media-ref/core";
import { createDb } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { expect, test } from "vite-plus/test";
import { createAgentRunner, createBackgroundWorker } from "../src/worker.ts";
import { agentSlots, parseDockerAgentJobs, explorationLimits } from "../src/agent-jobs.ts";

test("each replica can raise exploration concurrency without starting extra reviews", () => {
  expect(agentSlots(["exploration"])).toHaveLength(4);
  expect(agentSlots(["review_agent"], "8")).toEqual(["review_agent", "review_agent"]);
  const slots = agentSlots(["review_agent", "exploration"], "8");
  expect(slots.filter((type) => type === "exploration")).toHaveLength(8);
  expect(slots.filter((type) => type === "review_agent")).toHaveLength(2);
  for (const bad of ["0", "-1", "2.5", "8x", "9"]) {
    expect(() => agentSlots(["exploration"], bad)).toThrow("EXPLORATION_CONCURRENCY");
  }
});

test("deploys preserve default limits and cap Worker-only exploration during rollback", () => {
  expect(explorationLimits([], {})).toEqual({ batch: 3, dailyJobs: 5000, tokens: 400_000_000 });
  const env = {
    EXPLORATION_BATCH_SIZE: "6",
    EXPLORATION_DAILY_BUDGET: "12000",
    EXPLORATION_DAILY_TOKEN_BUDGET: "gateway",
  };
  expect(explorationLimits(["exploration"], env)).toEqual({
    batch: 6,
    dailyJobs: 12000,
    tokens: "gateway",
  });
  expect(explorationLimits(["review_agent"], env).batch).toBe(3);
  expect(explorationLimits(["exploration"], { EXPLORATION_BATCH_SIZE: "4" }).batch).toBe(4);
  expect(explorationLimits([], { EXPLORATION_DAILY_BUDGET: "0" }).dailyJobs).toBe(0);
  expect(() => explorationLimits([], { EXPLORATION_BATCH_SIZE: "0" })).toThrow(
    "EXPLORATION_BATCH_SIZE",
  );
  expect(() => explorationLimits([], { EXPLORATION_DAILY_TOKEN_BUDGET: "2B" })).toThrow(
    "EXPLORATION_DAILY_TOKEN_BUDGET",
  );
});

test("only agent jobs can change owner", () => {
  expect(parseDockerAgentJobs(undefined)).toEqual([]);
  expect(parseDockerAgentJobs("review_agent, exploration")).toEqual([
    "review_agent",
    "exploration",
  ]);
  expect(() => parseDockerAgentJobs("review_agent,")).toThrow();
  expect(() => parseDockerAgentJobs("evidence_check")).toThrow();
  expect(() => parseDockerAgentJobs("exploration,exploration")).toThrow();
});

test("cron still schedules exploration, pauses on a backlog and dispatches ordinary jobs", async ({
  onTestFinished,
}) => {
  const { db, cleanup } = await createTestDb();
  onTestFinished(cleanup);
  const now = new Date("2026-12-29T02:05:00Z");
  const sent: JobQueueMessage[] = [];
  const worker = createBackgroundWorker({
    db,
    now: () => now,
    outbound: createFakeOutboundClient(),
    queue: {
      async send(message) {
        sent.push(message);
      },
    },
    config: {
      dockerAgentJobs: ["exploration", "review_agent"],
      exploration: { dailyBudget: 10, batchSize: 1 },
      enableDailyTmdbSync: false,
    },
  });
  for (const key of ["tmdb:movie:1", "tmdb:movie:2"]) {
    await recordDemandForRead(db, { rawKey: key, queryResult: { kind: "not_found", key }, now });
  }
  for (const jobType of ["review_agent", "evidence_check"]) {
    await enqueueJob(db, { jobType, runAfter: now });
  }
  await worker.scheduled();
  await worker.scheduled();
  expect(sent.map((m) => m.jobType)).toEqual(["evidence_check"]);
  const jobs = await db
    .selectFrom("background_jobs")
    .selectAll()
    .where("status", "=", "pending")
    .execute();
  expect(jobs.map((j) => j.job_type).sort()).toEqual(["exploration", "review_agent"]);
  expect(jobs.every((j) => j.attempts === 0)).toBe(true);
});

test("only one replica runs the job and a stale replica cannot commit after takeover", async ({
  onTestFinished,
}) => {
  const { db, cleanup, connectionString } = await createTestDb();
  const secondDb = createDb(connectionString);
  onTestFinished(cleanup);
  onTestFinished(() => secondDb.destroy());
  let now = new Date("2026-12-29T02:00:00Z");
  const { job } = await enqueueJob(db, { jobType: "review_agent", runAfter: now });
  const commits: number[] = [];
  let signalStart!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStart = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const replica = (db: typeof secondDb) =>
    createAgentRunner({
      db,
      now: () => now,
      outbound: createFakeOutboundClient(),
      handlers: {
        async review_agent({ job }) {
          if (job.leaseGeneration === 1) {
            signalStart();
            await resume;
          }
          return {
            status: "completed",
            async onCommit() {
              commits.push(job.leaseGeneration);
            },
          };
        },
      },
    });
  const first = replica(db)("review_agent");
  const run = replica(secondDb);
  await started;
  expect(await run("review_agent")).toBeNull();
  now = new Date(now.getTime() + 11 * 60_000);
  expect(await run("review_agent")).toMatchObject({ outcome: "completed" });
  finish();
  expect(await first).toMatchObject({ outcome: "discarded" });
  expect(commits).toEqual([2]);
  expect(await getJobById(db, job.id)).toMatchObject({ status: "completed", attempts: 2 });
});

test("an in-flight lease survives cutover and a failed run backs off before retry", async ({
  onTestFinished,
}) => {
  const { db, cleanup } = await createTestDb();
  onTestFinished(cleanup);
  let now = new Date("2026-12-29T02:00:00Z");
  const { job } = await enqueueJob(db, { jobType: "review_agent", runAfter: now });
  await claimDueJobs(db, { now, batchSize: 1, leaseDurationMs: 60_000 });
  const run = createAgentRunner({
    db,
    now: () => now,
    outbound: createFakeOutboundClient(),
    handlers: {
      async review_agent({ job }) {
        return job.leaseGeneration === 2
          ? { status: "retry", delayMs: 1000, errorMessage: "upstream busy" }
          : { status: "completed" };
      },
    },
  });
  expect(await run("review_agent")).toBeNull();
  now = new Date(now.getTime() + 60_000);
  expect(await run("review_agent")).toMatchObject({ outcome: "rescheduled" });
  expect(await run("review_agent")).toBeNull();
  now = new Date(now.getTime() + 1000);
  expect(await run("review_agent")).toMatchObject({ outcome: "completed" });
  expect(await getJobById(db, job.id)).toMatchObject({ status: "completed", attempts: 3 });
});

test("two independent pools share the work without double claims", async ({ onTestFinished }) => {
  const { db, cleanup, connectionString } = await createTestDb();
  const secondDb = createDb(connectionString);
  onTestFinished(cleanup);
  onTestFinished(() => secondDb.destroy());
  const now = new Date("2026-12-29T02:00:00Z");
  const queued = await Promise.all(
    Array.from({ length: 12 }, () =>
      enqueueJob(db, {
        jobType: "review_agent",
        runAfter: now,
        payload: { changeRequestId: crypto.randomUUID() },
      }),
    ),
  );
  const runners = [db, secondDb].map((pool) =>
    createAgentRunner({ db: pool, now: () => now, outbound: createFakeOutboundClient() }),
  );
  const seen = new Set<string>();
  for (let i = 0; i < 6; i++) {
    const pair = await Promise.all(runners.map((run) => run("review_agent")));
    for (const result of pair) {
      expect(result?.outcome).toBe("completed");
      seen.add(result!.jobId);
    }
  }
  expect(seen).toEqual(new Set(queued.map(({ job }) => job.id)));
  const rows = await db.selectFrom("background_jobs").select(["attempts", "result"]).execute();
  for (const row of rows)
    expect(row).toMatchObject({ attempts: 1, result: { reason: "change_request_not_found" } });
});

test("Worker rescues overdue jobs but leaves fresh work and live leases to Docker", async ({
  onTestFinished,
}) => {
  const { db, cleanup } = await createTestDb();
  onTestFinished(cleanup);
  const now = new Date("2026-12-29T02:00:00Z");
  const old = new Date(now.getTime() - 20 * 60_000);
  const sent: JobQueueMessage[] = [];
  const worker = createBackgroundWorker({
    db,
    now: () => now,
    outbound: createFakeOutboundClient(),
    queue: {
      async send(message) {
        sent.push(message);
      },
    },
    config: { jobTypes: ["review_agent"], dockerAgentJobs: ["review_agent"] },
  });
  const { job: expired } = await enqueueJob(db, { jobType: "review_agent", runAfter: old });
  await claimDueJobs(db, { now: old, batchSize: 1, leaseDurationMs: 5 * 60_000 });
  const { job: live } = await enqueueJob(db, { jobType: "review_agent", runAfter: old });
  await claimDueJobs(db, { now: old, batchSize: 1, leaseDurationMs: 25 * 60_000 });
  const { job: overdue } = await enqueueJob(db, { jobType: "review_agent", runAfter: old });
  const { job: fresh } = await enqueueJob(db, { jobType: "review_agent", runAfter: now });
  await worker.scheduled();
  expect(sent.map((m) => m.jobId).sort()).toEqual([expired.id, overdue.id].sort());
  expect(await getJobById(db, live.id)).toMatchObject({ attempts: 1, status: "leased" });
  expect(await getJobById(db, fresh.id)).toMatchObject({ attempts: 0, status: "pending" });
});
