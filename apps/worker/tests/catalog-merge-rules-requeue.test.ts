import type { ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_MERGE_RULES_SYNC_KEY,
  CATALOG_MERGE_RULES_VERSION,
  EXPLORATION_JOB_TYPE,
  requeueCatalogDemandsForMergeRules,
  type JobQueueMessage,
} from "@media-ref/core";
import type { Db, DemandNamespaceGroupRow, DemandStatusRow } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

// #493: catalog demands that fell into not_found under older merge and season-placement rules are
// made due again once per CATALOG_MERGE_RULES_VERSION, without touching their not_found_count.

const DAY = 24 * 60 * 60 * 1000;

async function addMedia(db: Db, title: string) {
  return (
    await db
      .insertInto("media")
      .values({
        type: "tv",
        title,
        original_title: title,
        year: 2024,
        baseline: "tmdb",
        seasons: JSON.stringify([{ season: 1, episodeCount: 10, airYear: 2024 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

async function addDemand(
  db: Db,
  input: {
    mediaId: string;
    season?: number | null;
    group?: DemandNamespaceGroupRow;
    status?: DemandStatusRow;
    notFoundCount?: number;
    nextEligibleAt: Date;
    lastExploredAt: Date | null;
  },
) {
  return (
    await db
      .insertInto("demands")
      .values({
        media_id: input.mediaId,
        season: input.season ?? 1,
        namespace_group: input.group ?? "catalog",
        status: input.status ?? "not_found",
        not_found_count: input.notFoundCount ?? 4,
        next_eligible_at: input.nextEligibleAt,
        last_explored_at: input.lastExploredAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

async function readDemand(db: Db, id: string) {
  return db
    .selectFrom("demands")
    .select(["status", "not_found_count", "next_eligible_at", "last_explored_at"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

describe("catalog merge-rules requeue (#493)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
  });

  test("moves backed-off not_found catalog demands once per version, in batches", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-12-18T00:03:00.000Z");
    const later = new Date(now.getTime() + 30 * DAY);

    const oldest = await addDemand(db, {
      mediaId: await addMedia(db, "孤儿季 A"),
      nextEligibleAt: later,
      lastExploredAt: new Date(now.getTime() - 3 * DAY),
    });
    const older = await addDemand(db, {
      mediaId: await addMedia(db, "孤儿季 B"),
      nextEligibleAt: later,
      lastExploredAt: new Date(now.getTime() - 1 * DAY),
    });
    // Left alone: platform demands, other statuses, and a not_found demand already due.
    const otherMedia = await addMedia(db, "其他");
    const platform = await addDemand(db, {
      mediaId: otherMedia,
      group: "platform",
      nextEligibleAt: later,
      lastExploredAt: new Date(now.getTime() - DAY),
    });
    const fulfilled = await addDemand(db, {
      mediaId: otherMedia,
      season: 2,
      status: "fulfilled",
      nextEligibleAt: later,
      lastExploredAt: new Date(now.getTime() - DAY),
    });
    const alreadyDue = new Date(now.getTime() - 60_000);
    const due = await addDemand(db, {
      mediaId: otherMedia,
      season: 3,
      nextEligibleAt: alreadyDue,
      lastExploredAt: new Date(now.getTime() - DAY),
    });

    // The first sweep records when version 1 took effect and moves the oldest first.
    expect(await requeueCatalogDemandsForMergeRules(db, { now, batchSize: 1 })).toEqual({
      version: CATALOG_MERGE_RULES_VERSION,
      effectiveAt: now,
      requeued: 1,
    });
    expect(await readDemand(db, oldest)).toMatchObject({
      status: "not_found",
      not_found_count: 4,
      next_eligible_at: now,
    });
    expect((await readDemand(db, older)).next_eligible_at).toEqual(later);

    // An hour later, the next batch; the effective time stays.
    const hour = new Date(now.getTime() + 60 * 60 * 1000);
    expect(await requeueCatalogDemandsForMergeRules(db, { now: hour, batchSize: 1 })).toEqual({
      version: CATALOG_MERGE_RULES_VERSION,
      effectiveAt: now,
      requeued: 1,
    });
    expect((await readDemand(db, older)).next_eligible_at).toEqual(hour);
    expect((await readDemand(db, oldest)).next_eligible_at).toEqual(now);
    expect((await readDemand(db, platform)).next_eligible_at).toEqual(later);
    expect((await readDemand(db, fulfilled)).next_eligible_at).toEqual(later);
    expect((await readDemand(db, due)).next_eligible_at).toEqual(alreadyDue);

    // Explored again under version 1 and still not found: it backs off and is not moved again.
    const explored = new Date(hour.getTime() + 60_000);
    await db
      .updateTable("demands")
      .set({
        not_found_count: 5,
        last_explored_at: explored,
        next_eligible_at: new Date(explored.getTime() + 30 * DAY),
      })
      .where("id", "=", oldest)
      .execute();
    const twoHours = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    expect(
      (await requeueCatalogDemandsForMergeRules(db, { now: twoHours, batchSize: 1 })).requeued,
    ).toBe(0);
    expect(await readDemand(db, oldest)).toMatchObject({ not_found_count: 5 });

    const state = await db
      .selectFrom("sync_state")
      .select("metadata")
      .where("sync_key", "=", CATALOG_MERGE_RULES_SYNC_KEY)
      .executeTakeFirstOrThrow();
    expect(state.metadata).toMatchObject({
      version: CATALOG_MERGE_RULES_VERSION,
      effectiveAt: now.toISOString(),
      requeued: 2,
    });

    // A raised version takes effect at its first sweep: the demand explored under the old one
    // moves once more.
    const next = CATALOG_MERGE_RULES_VERSION + 1;
    const bumped = new Date(twoHours.getTime() + DAY);
    expect(
      await requeueCatalogDemandsForMergeRules(db, { now: bumped, version: next }),
    ).toMatchObject({ version: next, effectiveAt: bumped, requeued: 1 });
    expect(await readDemand(db, oldest)).toMatchObject({
      not_found_count: 5,
      next_eligible_at: bumped,
    });

    // A deploy rolled back to the older version leaves the newer record alone.
    expect(
      await requeueCatalogDemandsForMergeRules(db, { now: new Date(bumped.getTime() + DAY) }),
    ).toEqual({ version: null, effectiveAt: null, requeued: 0 });
  });

  test("the hourly cron step makes the demand due and the same tick's scheduler leases it", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-12-18T05:03:00.000Z");
    const demand = await addDemand(db, {
      mediaId: await addMedia(db, "孤儿季"),
      nextEligibleAt: new Date(now.getTime() + 20 * DAY),
      lastExploredAt: new Date(now.getTime() - 10 * DAY),
    });

    const emitted: JobQueueMessage[] = [];
    let clock = new Date(now.getTime() - 60_000);
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({
        fetchExternal(request) {
          throw new Error(`Unexpected request: ${request.url}`);
        },
      }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, defaultRetryDelayMs: 0 },
      now: () => clock,
    });
    const scheduledAt = (at: Date): ScheduledController => ({
      scheduledTime: at.getTime(),
      cron: "* * * * *",
      noRetry() {},
    });

    // Off the hourly minute nothing moves.
    await worker.scheduled(scheduledAt(clock));
    expect((await readDemand(db, demand)).status).toBe("not_found");

    clock = now;
    await worker.scheduled(scheduledAt(now));
    expect(await readDemand(db, demand)).toMatchObject({ status: "leased", not_found_count: 4 });
    expect(
      emitted.filter(
        (m) =>
          m.jobType === EXPLORATION_JOB_TYPE &&
          (m.payload as { demandId?: string }).demandId === demand,
      ),
    ).toHaveLength(1);
  });
});
