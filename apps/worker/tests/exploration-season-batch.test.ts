import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  bilibiliAdapter,
  createAdapterRegistry,
  createChangeRequest,
  createExplorationAgentExecutor,
  createExplorationJobHandler,
  deriveExplorationTaskId,
  ensureExplorationAgentUser,
  EXPLORATION_JOB_TYPE,
  listDemands,
  listExplorationActivity,
  scheduleExplorationJobs,
  type ExplorationExecutionContext,
  type ExplorationExecutionResult,
  type JobQueueMessage,
  type Tier3Adapter,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

function scheduledAt(time: Date): ScheduledController {
  return { scheduledTime: time.getTime(), cron: "* * * * *", noRetry() {} };
}

function queueBatch(bodies: JobQueueMessage[], timestamp: Date): MessageBatch<JobQueueMessage> {
  const messages: Message<JobQueueMessage>[] = bodies.map((body, index) => ({
    id: `msg-${index}-${body.jobId}-gen-${body.leaseGeneration}`,
    timestamp,
    body,
    attempts: 1,
    ack() {},
    retry() {},
  }));
  return {
    queue: "media-ref-jobs",
    messages,
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

const bilibiliTier3: Tier3Adapter<"bilibili"> = {
  ...bilibiliAdapter,
  tier: 3,
  async search() {
    return { status: "ok", candidates: [] };
  },
};

describe("Platform exploration of several seasons of one media (#239)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function setup(seasons: number[], options: { leasedSeason?: number; now: Date }) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "Slow Horses",
        original_title: "Slow Horses",
        year: 2022,
        seasons: JSON.stringify(
          [1, 2, 3, 4, 5].map((season) => ({ season, episodeCount: 6, airYear: 2021 + season })),
        ),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("demands")
      .values(
        seasons.map((season, index) => ({
          media_id: media.id,
          season,
          namespace_group: "platform" as const,
          demand_count: 10 - index,
          status: season === options.leasedSeason ? ("leased" as const) : ("open" as const),
          lease_generation: season === options.leasedSeason ? 1 : 0,
          lease_expires_at:
            season === options.leasedSeason ? new Date(options.now.getTime() + 10 * 60_000) : null,
          next_eligible_at: options.now,
          last_demanded_at: options.now,
        })),
      )
      .execute();
    return { testDb, mediaId: media.id };
  }

  test("seasons of one media share one job, run in turn, and are settled one by one", async () => {
    const t0 = new Date("2026-12-01T09:00:00.000Z");
    const { testDb, mediaId } = await setup([5, 3, 2], { now: t0 });

    const emitted: JobQueueMessage[] = [];
    const calls: ExplorationExecutionContext[] = [];
    let running = 0;
    let maxRunning = 0;
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound: createFakeOutboundClient(),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      adapterRegistry: createAdapterRegistry([bilibiliTier3]),
      explorationExecutor: async (ctx): Promise<ExplorationExecutionResult> => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        calls.push(ctx);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return {
          platformOutcomes: [
            ctx.season === 5
              ? { namespace: "bilibili", status: "transient_error", reason: "timeout_504" }
              : { namespace: "bilibili", status: "not_found", reason: "no_results" },
          ],
        };
      },
      config: {
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10, notFoundBackoffSeconds: [3_600] },
      },
      now: () => t0,
    });

    await worker.scheduled(scheduledAt(t0));
    expect(emitted).toHaveLength(1);
    const payload = emitted[0]!.payload as Record<string, unknown>;
    expect(payload.season).toBe(2);
    expect(
      (payload.seasonDemands as Array<{ season: number }>).map((demand) => demand.season),
    ).toEqual([2, 3, 5]);
    const budget = await testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("consumed")
      .executeTakeFirstOrThrow();
    expect(budget.consumed).toBe(1);

    const summary = await worker.queue(queueBatch(emitted, t0));
    expect(summary.completed).toBe(1);
    expect(calls.map((ctx) => ctx.season)).toEqual([2, 3, 5]);
    expect(maxRunning).toBe(1);
    expect(new Set(calls.map((ctx) => ctx.demandId)).size).toBe(3);
    expect(calls.every((ctx) => ctx.timeBudgetMs !== undefined)).toBe(true);

    const demands = await listDemands(testDb.readDb, { mediaId });
    const bySeason = new Map(demands.map((demand) => [demand.season, demand]));
    expect(bySeason.get(2)).toMatchObject({ status: "not_found", notFoundCount: 1 });
    expect(bySeason.get(3)).toMatchObject({ status: "not_found", notFoundCount: 1 });
    expect(bySeason.get(5)).toMatchObject({
      status: "open",
      notFoundCount: 0,
      nextEligibleAt: "2026-12-01T10:00:00.000Z",
    });

    // The platform is recorded as checked once for the job, not once per season.
    const check = await testDb.readDb
      .selectFrom("platform_checks")
      .select("attempt_count")
      .where("media_id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(check.attempt_count).toBe(1);

    const activity = await listExplorationActivity(testDb.readDb, {
      now: t0,
      limit: 10,
      includeLive: true,
    });
    expect(activity.recent).toHaveLength(1);
    expect(activity.recent[0]).toMatchObject({ mediaId, season: 2, seasons: [2, 3, 5] });
    expect(activity.recent[0]!.platforms.map((p) => [p.season, p.status])).toEqual([
      [2, "not_found"],
      [3, "not_found"],
      [5, "retry"],
    ]);
    expect(activity.summary?.explored).toBe(1);
  });

  test("another season waits while a run of its media is under way, and a job holds at most the cap", async () => {
    const t0 = new Date("2026-12-01T09:00:00.000Z");
    const busy = await setup([1, 2], { leasedSeason: 1, now: t0 });
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: busy.testDb.writeDb,
      outbound: createFakeOutboundClient(),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      adapterRegistry: createAdapterRegistry([bilibiliTier3]),
      explorationExecutor: async () => ({ platformOutcomes: [] }),
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 } },
      now: () => t0,
    });
    await worker.scheduled(scheduledAt(t0));
    expect(emitted).toHaveLength(0);

    const capped = await setup([1, 2, 3, 4], { now: t0 });
    const cappedEmitted: JobQueueMessage[] = [];
    const cappedWorker = createBackgroundWorker({
      db: capped.testDb.writeDb,
      outbound: createFakeOutboundClient(),
      queue: {
        async send(message) {
          cappedEmitted.push(message);
        },
      },
      adapterRegistry: createAdapterRegistry([bilibiliTier3]),
      explorationExecutor: async () => ({ platformOutcomes: [] }),
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 } },
      now: () => t0,
    });
    await cappedWorker.scheduled(scheduledAt(t0));
    expect(cappedEmitted).toHaveLength(1);
    expect(
      (cappedEmitted[0]!.payload.seasonDemands as Array<{ season: number }>).map((d) => d.season),
    ).toEqual([1, 2, 3]);
    const fourth = (await listDemands(capped.testDb.readDb, { mediaId: capped.mediaId })).find(
      (demand) => demand.season === 4,
    );
    expect(fourth?.status).toBe("open");
  });

  test("a season left without time is handed back at once, and a failed job releases every season", async () => {
    const t0 = new Date("2026-12-01T09:00:00.000Z");
    const { testDb, mediaId } = await setup([1, 2], { now: t0 });
    const emitted: JobQueueMessage[] = [];
    const seasons: Array<number | null> = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound: createFakeOutboundClient(),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      adapterRegistry: createAdapterRegistry([bilibiliTier3]),
      explorationExecutor: async (ctx) => {
        seasons.push(ctx.season);
        return {
          platformOutcomes: [{ namespace: "bilibili", status: "not_found", reason: "no_results" }],
        };
      },
      config: {
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10, batchTimeBudgetMs: 1_000 },
      },
      now: () => t0,
    });
    await worker.scheduled(scheduledAt(t0));
    await worker.queue(queueBatch(emitted, t0));
    expect(seasons).toEqual([1]);
    const demands = await listDemands(testDb.readDb, { mediaId });
    expect(demands.find((d) => d.season === 1)).toMatchObject({ status: "not_found" });
    expect(demands.find((d) => d.season === 2)).toMatchObject({
      status: "open",
      notFoundCount: 0,
      nextEligibleAt: t0.toISOString(),
    });
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job.result).toMatchObject({ seasons: [1], deferredSeasons: [2] });

    // A job that fails for good hands back all of its seasons, not only the first.
    const failing = await setup([1, 2], { now: t0 });
    const failingEmitted: JobQueueMessage[] = [];
    const failingWorker = createBackgroundWorker({
      db: failing.testDb.writeDb,
      outbound: createFakeOutboundClient(),
      queue: {
        async send(message) {
          failingEmitted.push(message);
        },
      },
      adapterRegistry: createAdapterRegistry([bilibiliTier3]),
      explorationExecutor: async () => {
        throw new Error("model gateway down");
      },
      config: {
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10, jobMaxAttempts: 1 },
      },
      now: () => t0,
    });
    await failingWorker.scheduled(scheduledAt(t0));
    const summary = await failingWorker.queue(queueBatch(failingEmitted, t0));
    expect(summary.failed).toBe(1);
    const released = await listDemands(failing.testDb.readDb, { mediaId: failing.mediaId });
    expect(released.map((d) => d.status)).toEqual(["open", "open"]);
  });
  test("each season of a job submits its own change request on the same platform", async () => {
    const t0 = new Date("2026-12-01T09:00:00.000Z");
    const { testDb, mediaId } = await setup([1, 2], { now: t0 });
    const db = testDb.writeDb;
    const adapterRegistry = createAdapterRegistry([bilibiliTier3]);
    const job = (await scheduleExplorationJobs(db, { now: t0, adapterRegistry })).jobs[0]!;
    expect((job.payload.seasonDemands as unknown[]).length).toBe(2);

    const agentUser = await ensureExplorationAgentUser(db);
    const agent = createExplorationAgentExecutor({
      discover: async () => ({ candidates: [], sources: [], dropped: [] }),
    });
    const created = new Map<number | null, string>();
    const handler = createExplorationJobHandler({
      adapterRegistry,
      // Each season submits on bilibili under the task id the agent derives for it, as its
      // mapping tool would; the agent then has to find that season's request, not another's.
      executor: async (ctx) => {
        const taskId = await deriveExplorationTaskId(
          ctx.jobId,
          "bilibili",
          ctx.targetNamespaces.length,
          ctx.submissionScope,
        );
        const cr = await createChangeRequest(db, {
          submitterUserId: agentUser,
          submitterType: "agent",
          targetExternalKey: mediaId,
          demandId: ctx.demandId,
          taskId,
          namespace: "bilibili",
          nativeId: `ss10${ctx.season}`,
          variantDescription: "原声",
          segments: [
            {
              season: ctx.season!,
              episodeStart: 1,
              episodeEnd: 6,
              targetEpisodeStart: 1,
              baseline: "tmdb",
            },
          ],
          initialStatus: "needs_review",
          now: t0,
        });
        created.set(ctx.season, cr.id);
        return agent(ctx);
      },
    });
    const outcome = await handler({
      db,
      outbound: createFakeOutboundClient(),
      now: t0,
      job: { ...job, leaseExpiresAt: null },
    });
    expect(outcome.status).toBe("completed");
    const result = (outcome as { result: Record<string, unknown> }).result;
    const runs = result.seasonRuns as Array<{
      season: number;
      platformOutcomes: Array<{ namespace: string; status: string; changeRequestId?: string }>;
    }>;
    expect(created.size).toBe(2);
    expect(created.get(1)).not.toBe(created.get(2));
    for (const run of runs) {
      expect(run.platformOutcomes).toEqual([
        expect.objectContaining({
          namespace: "bilibili",
          status: "submitted",
          changeRequestId: created.get(run.season),
        }),
      ]);
    }
    const requests = await testDb.readDb
      .selectFrom("change_requests")
      .select(["demand_id", "task_id"])
      .where("namespace", "=", "bilibili")
      .execute();
    expect(new Set(requests.map((r) => r.task_id)).size).toBe(2);
    expect(new Set(requests.map((r) => r.demand_id)).size).toBe(2);
  });
});
