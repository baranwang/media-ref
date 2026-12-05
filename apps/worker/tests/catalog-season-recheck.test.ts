import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  CATALOG_SEASON_RECHECK_REASON,
  DOUBAN_API,
  verifyAndAutoMergeDuplicateMedia,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
} from "@media-ref/core";
import type { BaselineSourceRow, Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// #309: Douban entries of later seasons that older code left on their series as their own season 1
// (#306). The re-check moves each to the season its title, year and count name, through a revision.

type Season = { season: number; episodeCount: number; airYear: number };

/** Douban entries as frodo returns them. */
const DOUBAN: Record<string, { title: string; year: string; episodes: number }> = {
  // 怪奇物语 第五季 on TMDB-baseline 怪奇物语.
  "35774681": { title: "怪奇物语 第五季", year: "2025", episodes: 8 },
  // 鱿鱼游戏 第二季 on Douban-baseline 鱿鱼游戏, in its baseline.
  "35656342": { title: "鱿鱼游戏 第二季", year: "2024", episodes: 7 },
  // 海绵宝宝 第二季: 20 半小时 on Douban, 39 short episodes in TMDB S2.
  "11612336": { title: "海绵宝宝 第二季", year: "2000", episodes: 20 },
  // 大江大河2: no season in its title.
  "30423905": { title: "大江大河2", year: "2020", episodes: 39 },
  // Same title, another show: a 2010 「第二季」 the 2019 series' S2 is not.
  "90000001": { title: "同名剧 第二季", year: "2010", episodes: 10 },
  // An animated 「第二季」 of the live-action show's S2 year, with another count.
  "90000002": { title: "真人剧 第二季", year: "2019", episodes: 12 },
};

let doubanDown = false;

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function httpStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = new URL(request.url);
  if (url.hostname === "frodo.douban.com") {
    if (doubanDown) return jsonResponse(request.url, { msg: "busy" }, 503);
    const id = /\/subject\/(\d+)$/.exec(url.pathname)?.[1];
    const entry = id ? DOUBAN[id] : undefined;
    if (entry) {
      return jsonResponse(request.url, {
        id,
        title: entry.title,
        original_title: entry.title,
        year: entry.year,
        type: "tv",
        is_tv: true,
        episodes_count: entry.episodes,
      });
    }
  }
  throw new Error(`Unexpected request: ${request.namespace} ${request.url}`);
}

function scheduledAt(now: Date): ScheduledController {
  return { scheduledTime: now.getTime(), cron: "* * * * *", noRetry() {} };
}

function queueBatch(bodies: JobQueueMessage[], timestamp: Date): MessageBatch<JobQueueMessage> {
  return {
    queue: "media-ref-jobs",
    messages: bodies.map(
      (body, index) =>
        ({
          id: `msg-${index}-${body.jobId}`,
          timestamp,
          body,
          attempts: 1,
          ack() {},
          retry() {},
        }) as Message<JobQueueMessage>,
    ),
    metadata: { metrics: { backlogCount: bodies.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

async function addMedia(
  db: Db,
  input: { title: string; year: number; baseline: BaselineSourceRow; seasons: Season[] },
) {
  return (
    await db
      .insertInto("media")
      .values({
        type: "tv",
        title: input.title,
        original_title: input.title,
        year: input.year,
        baseline: input.baseline,
        seasons: JSON.stringify(input.seasons),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

async function addDouban(
  db: Db,
  mediaId: string,
  nativeId: string,
  segment: { season: number; episodeEnd: number | null; baseline: BaselineSourceRow },
  options: { locked?: boolean } = {},
) {
  const row = await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      namespace: "douban",
      native_id: nativeId,
      status: "confirmed",
      locked: options.locked ?? false,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const stored = {
    season: segment.season,
    episodeStart: 1,
    episodeEnd: segment.episodeEnd,
    targetEpisodeStart: 1,
    baseline: segment.baseline,
    nonLinear: false,
    needsReview: false,
  };
  await db
    .insertInto("segments")
    .values({
      association_id: row.id,
      season: segment.season,
      episode_start: 1,
      episode_end: segment.episodeEnd,
      target_episode_start: 1,
      baseline: segment.baseline,
    })
    .execute();
  const revision = await db
    .insertInto("association_revisions")
    .values({
      association_id: row.id,
      revision_number: 1,
      status: "confirmed",
      segments: JSON.stringify([stored]),
      reason: "initial_catalog_target",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("associations")
    .set({ current_revision_id: revision.id })
    .where("id", "=", row.id)
    .execute();
  return row.id;
}

async function addTmdbId(db: Db, mediaId: string, nativeId: string) {
  await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      namespace: "tmdb",
      native_id: nativeId,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
}

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end", "baseline", "non_linear", "needs_review"])
    .where("association_id", "=", associationId)
    .orderBy("season")
    .execute();
}

const STRANGER_SEASONS: Season[] = [
  { season: 1, episodeCount: 8, airYear: 2016 },
  { season: 2, episodeCount: 9, airYear: 2017 },
  { season: 3, episodeCount: 8, airYear: 2019 },
  { season: 4, episodeCount: 9, airYear: 2022 },
  { season: 5, episodeCount: 8, airYear: 2025 },
];
const SQUID_SEASONS: Season[] = [
  { season: 1, episodeCount: 9, airYear: 2021 },
  { season: 2, episodeCount: 7, airYear: 2024 },
  { season: 3, episodeCount: 6, airYear: 2025 },
];
const SPONGEBOB_SEASONS: Season[] = [
  { season: 1, episodeCount: 41, airYear: 1999 },
  { season: 2, episodeCount: 39, airYear: 2000 },
  { season: 3, episodeCount: 37, airYear: 2001 },
];
const DAJIANG_SEASONS: Season[] = [
  { season: 1, episodeCount: 47, airYear: 2018 },
  { season: 2, episodeCount: 39, airYear: 2020 },
  { season: 3, episodeCount: 26, airYear: 2024 },
];
const NAMESAKE_SEASONS: Season[] = [
  { season: 1, episodeCount: 10, airYear: 2017 },
  { season: 2, episodeCount: 10, airYear: 2019 },
];

describe("re-check of catalog entries recorded on the wrong season (#309)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
  });

  test("moves later-season entries to the season they are, once per rules version; other shows stay", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = true;
    const now = new Date("2026-12-05T00:11:00.000Z");

    const stranger = await addMedia(db, {
      title: "怪奇物语",
      year: 2016,
      baseline: "tmdb",
      seasons: STRANGER_SEASONS,
    });
    await addTmdbId(db, stranger, "tv:66732");
    const strangerFive = await addDouban(db, stranger, "35774681", {
      season: 1,
      episodeEnd: 8,
      baseline: "douban",
    });
    const squid = await addMedia(db, {
      title: "鱿鱼游戏",
      year: 2021,
      baseline: "douban",
      seasons: SQUID_SEASONS,
    });
    const squidTwo = await addDouban(db, squid, "35656342", {
      season: 1,
      episodeEnd: 7,
      baseline: "douban",
    });
    const sponge = await addMedia(db, {
      title: "海绵宝宝",
      year: 1999,
      baseline: "tmdb",
      seasons: SPONGEBOB_SEASONS,
    });
    await addTmdbId(db, sponge, "tv:387");
    const spongeTwo = await addDouban(db, sponge, "11612336", {
      season: 1,
      episodeEnd: 20,
      baseline: "douban",
    });
    const dajiang = await addMedia(db, {
      title: "大江大河",
      year: 2018,
      baseline: "tmdb",
      seasons: DAJIANG_SEASONS,
    });
    const dajiangTwo = await addDouban(db, dajiang, "30423905", {
      season: 1,
      episodeEnd: null,
      baseline: "douban",
    });
    // Another show by the same name, and an animated namesake: no season of theirs fits.
    const namesake = await addMedia(db, {
      title: "同名剧",
      year: 2017,
      baseline: "tmdb",
      seasons: NAMESAKE_SEASONS,
    });
    const otherYear = await addDouban(db, namesake, "90000001", {
      season: 1,
      episodeEnd: 10,
      baseline: "douban",
    });
    const liveAction = await addMedia(db, {
      title: "真人剧",
      year: 2017,
      baseline: "tmdb",
      seasons: NAMESAKE_SEASONS,
    });
    const animated = await addDouban(db, liveAction, "90000002", {
      season: 1,
      episodeEnd: 12,
      baseline: "douban",
    });
    // Never queued: in the media's baseline on a TMDB series, or locked.
    const placed = await addDouban(db, stranger, "26359270", {
      season: 1,
      episodeEnd: 8,
      baseline: "tmdb",
    });
    const lockedEntry = await addDouban(
      db,
      sponge,
      "90000003",
      { season: 1, episodeEnd: 20, baseline: "douban" },
      { locked: true },
    );

    let clock = now;
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({ fetchExternal: httpStub }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        defaultRetryDelayMs: 0,
      },
      now: () => clock,
    });
    const run = async (at: Date) => {
      clock = at;
      await worker.scheduled(scheduledAt(at));
      const checks = emitted.splice(0).filter((m) => m.jobType === CATALOG_SEASON_RECHECK_JOB_TYPE);
      if (checks.length > 0) await worker.queue(queueBatch(checks, at));
      return checks.map((m) => (m.payload as { associationId: string }).associationId).sort();
    };

    // Off the sweep's minute nothing is queued.
    expect(await run(new Date(now.getTime() - 60_000))).toEqual([]);
    const queued = [strangerFive, squidTwo, spongeTwo, dajiangTwo, otherYear, animated].sort();
    expect(await run(now)).toEqual(queued);
    // Douban down: nothing moves until a read succeeds.
    expect(await segmentsOf(db, strangerFive)).toMatchObject([{ season: 1, baseline: "douban" }]);

    doubanDown = false;
    const later = new Date(now.getTime() + 60_000);
    clock = later;
    await worker.scheduled(scheduledAt(later));
    const retried = emitted.splice(0).filter((m) => m.jobType === CATALOG_SEASON_RECHECK_JOB_TYPE);
    expect(
      retried.map((m) => (m.payload as { associationId: string }).associationId).sort(),
    ).toEqual(queued);
    await worker.queue(queueBatch(retried, later));

    expect(await segmentsOf(db, strangerFive)).toEqual([
      {
        season: 5,
        episode_start: 1,
        episode_end: 8,
        baseline: "tmdb",
        non_linear: false,
        needs_review: false,
      },
    ]);
    // Same baseline, but its title names season 2 of that year and count.
    expect(await segmentsOf(db, squidTwo)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: 7,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      },
    ]);
    // 20 半小时 are TMDB's 39 short episodes in parts: the whole season, non-linear (#225, #279).
    expect(await segmentsOf(db, spongeTwo)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: 39,
        baseline: "tmdb",
        non_linear: true,
        needs_review: false,
      },
    ]);
    // No season in its title: the only TMDB season of its year and count; the open end bounded.
    expect(await segmentsOf(db, dajiangTwo)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: 39,
        baseline: "tmdb",
        non_linear: false,
        needs_review: false,
      },
    ]);
    // Other shows stay where they were.
    expect(await segmentsOf(db, otherYear)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, animated)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, lockedEntry)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, placed)).toMatchObject([{ season: 1, baseline: "tmdb" }]);

    // Each move is a revision naming the rule and the evidence, by no account.
    const revision = await db
      .selectFrom("association_revisions")
      .innerJoin("associations", "associations.current_revision_id", "association_revisions.id")
      .select([
        "association_revisions.revision_number",
        "association_revisions.reason",
        "association_revisions.actor_user_id",
        "association_revisions.segments",
      ])
      .where("associations.id", "=", strangerFive)
      .executeTakeFirstOrThrow();
    expect(revision).toMatchObject({ revision_number: 2, actor_user_id: null });
    expect(revision.reason).toBe(
      `${CATALOG_SEASON_RECHECK_REASON}: same_year_and_count: 「怪奇物语 第五季」 (2025, 8 episodes) is season 5 of the media's tmdb seasons (2025, 8 episodes), not season 1 / douban`,
    );
    expect(revision.segments).toMatchObject([{ season: 5, baseline: "tmdb" }]);

    // What stayed says why, in its job's result.
    const results = await db
      .selectFrom("background_jobs")
      .select(["payload", "status", "result"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .execute();
    const resultOf = (id: string) =>
      results.find((r) => (r.payload as { associationId: string }).associationId === id);
    expect(resultOf(otherYear)).toMatchObject({
      status: "completed",
      result: {
        outcome: "kept",
        reason: "no_single_season",
        entry: { title: "同名剧 第二季", airYear: 2010, episodeCount: 10, titleSeason: 2 },
      },
    });
    expect(resultOf(animated)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });
    expect(resultOf(strangerFive)).toMatchObject({
      status: "completed",
      result: { outcome: "moved", placed: { season: 5, rule: "same_year_and_count" } },
    });

    // Checked once per rules version. The entries moved onto TMDB's baseline are not candidates any
    // more; 鱿鱼游戏's, on a Douban-baseline series, is read once more for its new revision and stays.
    expect(await run(new Date(now.getTime() + 15 * 60_000))).toEqual([squidTwo]);
    expect(await segmentsOf(db, squidTwo)).toMatchObject([{ season: 2, baseline: "douban" }]);
    expect(await run(new Date(now.getTime() + 30 * 60_000))).toEqual([]);
  });

  test("once the later season's entry moves, the series' season-1 entries merge in (鱿鱼游戏, 海绵宝宝)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = false;
    const now = new Date("2026-12-05T00:11:00.000Z");

    const squid = await addMedia(db, {
      title: "鱿鱼游戏",
      year: 2021,
      baseline: "douban",
      seasons: SQUID_SEASONS,
    });
    const squidTwo = await addDouban(db, squid, "35656342", {
      season: 1,
      episodeEnd: 7,
      baseline: "douban",
    });
    const squidOrphan = await addMedia(db, {
      title: "鱿鱼游戏 第一季",
      year: 2021,
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 9, airYear: 2021 }],
    });
    const squidOne = await addDouban(db, squidOrphan, "34812928", {
      season: 1,
      episodeEnd: 9,
      baseline: "douban",
    });
    const sponge = await addMedia(db, {
      title: "海绵宝宝",
      year: 1999,
      baseline: "tmdb",
      seasons: SPONGEBOB_SEASONS,
    });
    await addTmdbId(db, sponge, "tv:387");
    // As production has it: the second season's entry as its own S1 E1–20 / douban.
    const spongeTwo = await addDouban(db, sponge, "11612336", {
      season: 1,
      episodeEnd: 20,
      baseline: "douban",
    });
    const spongeOrphan = await addMedia(db, {
      title: "海绵宝宝 第一季",
      year: 1999,
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 20, airYear: 1999 }],
    });
    const spongeOne = await addDouban(db, spongeOrphan, "1456579", {
      season: 1,
      episodeEnd: 20,
      baseline: "douban",
    });

    const merge = (source: string, target: string) =>
      verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: source,
        mediaIdB: target,
        actorUserId: null,
        reason: "test_309",
      });
    // Before: the misplaced entry claims season 1 in the series' baseline.
    expect(await merge(squidOrphan, squid)).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({ fetchExternal: httpStub }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        defaultRetryDelayMs: 0,
      },
      now: () => now,
    });
    await worker.scheduled(scheduledAt(now));
    const checks = emitted.splice(0).filter((m) => m.jobType === CATALOG_SEASON_RECHECK_JOB_TYPE);
    // The orphans' own entries are not checked: each is its media's only season.
    expect(
      checks.map((m) => (m.payload as { associationId: string }).associationId).sort(),
    ).toEqual([squidTwo, spongeTwo].sort());
    await worker.queue(queueBatch(checks, now));
    expect(await segmentsOf(db, squidTwo)).toMatchObject([{ season: 2, baseline: "douban" }]);
    expect(await segmentsOf(db, spongeTwo)).toMatchObject([
      { season: 2, episode_start: 1, episode_end: 39, baseline: "tmdb", non_linear: true },
    ]);

    // The alert's next retry merges 鱿鱼游戏 第一季 onto S1.
    expect(await merge(squidOrphan, squid)).toMatchObject({ merged: true, targetMediaId: squid });
    expect(await segmentsOf(db, squidOne)).toMatchObject([
      { season: 1, episode_start: 1, episode_end: 9, baseline: "douban" },
    ]);
    // 海绵宝宝 第一季 then lands by #279's rule: TMDB S1's 41 short episodes are its 20 in parts.
    expect(await merge(spongeOrphan, sponge)).toMatchObject({
      merged: true,
      targetMediaId: sponge,
    });
    expect(await segmentsOf(db, spongeOne)).toMatchObject([
      { season: 1, episode_start: 1, episode_end: null, baseline: "tmdb", non_linear: true },
    ]);
  });
  test("an entry locked while it is read fails its check, so the sweep queues it again once unlocked", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = false;
    const now = new Date("2026-12-05T00:11:00.000Z");

    const stranger = await addMedia(db, {
      title: "怪奇物语",
      year: 2016,
      baseline: "tmdb",
      seasons: STRANGER_SEASONS,
    });
    await addTmdbId(db, stranger, "tv:66732");
    const strangerFive = await addDouban(db, stranger, "35774681", {
      season: 1,
      episodeEnd: 8,
      baseline: "douban",
    });

    // A reviewer locks the entry between the job reading it and moving it.
    let lockOnRead = true;
    const clock = now;
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({
        async fetchExternal(request) {
          if (lockOnRead && request.url.includes("/subject/35774681")) {
            lockOnRead = false;
            await db
              .updateTable("associations")
              .set({ locked: true })
              .where("id", "=", strangerFive)
              .execute();
          }
          return httpStub(request);
        },
      }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        defaultRetryDelayMs: 0,
      },
      now: () => clock,
    });
    await worker.scheduled(scheduledAt(now));
    const checks = emitted.splice(0).filter((m) => m.jobType === CATALOG_SEASON_RECHECK_JOB_TYPE);
    expect(checks).toHaveLength(1);
    await worker.queue(queueBatch(checks, now));

    expect(await segmentsOf(db, strangerFive)).toMatchObject([{ season: 1, baseline: "douban" }]);
    const job = await db
      .selectFrom("background_jobs")
      .select(["status", "error_message"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "failed", error_message: "association_locked" });
  });

  test("a TMDB sync that changes the seasons while the entry is read keeps it for a check of its own", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = false;
    const now = new Date("2026-12-05T00:11:00.000Z");

    const stranger = await addMedia(db, {
      title: "怪奇物语",
      year: 2016,
      baseline: "tmdb",
      seasons: STRANGER_SEASONS,
    });
    await addTmdbId(db, stranger, "tv:66732");
    const strangerFive = await addDouban(db, stranger, "35774681", {
      season: 1,
      episodeEnd: 8,
      baseline: "douban",
    });

    // TMDB sync rewrites the series' seasons between the job reading them and moving the entry.
    let lockOnRead = true;
    const clock = now;
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({
        async fetchExternal(request) {
          if (lockOnRead && request.url.includes("/subject/35774681")) {
            lockOnRead = false;
            await db
              .updateTable("media")
              .set({
                seasons: JSON.stringify(
                  STRANGER_SEASONS.map((s) => (s.season === 5 ? { ...s, episodeCount: 9 } : s)),
                ),
              })
              .where("id", "=", stranger)
              .execute();
          }
          return httpStub(request);
        },
      }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        defaultRetryDelayMs: 0,
      },
      now: () => clock,
    });
    await worker.scheduled(scheduledAt(now));
    const checks = emitted.splice(0).filter((m) => m.jobType === CATALOG_SEASON_RECHECK_JOB_TYPE);
    expect(checks).toHaveLength(1);
    await worker.queue(queueBatch(checks, now));

    expect(await segmentsOf(db, strangerFive)).toMatchObject([{ season: 1, baseline: "douban" }]);
    const job = await db
      .selectFrom("background_jobs")
      .select(["status", "result"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "MEDIA_CHANGED" },
    });
  });
});
