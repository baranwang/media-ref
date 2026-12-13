import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  CATALOG_SEASON_RECHECK_REASON,
  CATALOG_SEASON_RULES_VERSION,
  DOUBAN_API,
  enqueueCatalogSeasonRechecks,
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
  // #386: 干杯酒吧 第九季 (Cheers S9), 26 集 on Douban, 25 in TMDB S9; its 第一季.
  "20444509": { title: "干杯酒吧 第九季", year: "1990", episodes: 26 },
  "1957976": { title: "干杯酒吧 第一季", year: "1982", episodes: 22 },
  // #386: 魔鬼的计谋：死亡重启 (데블스 플랜: 데드 어게인), TMDB S3; the first season's entry.
  "37662385": { title: "魔鬼的计谋：死亡重启", year: "2026", episodes: 14 },
  "36151602": { title: "魔鬼的计谋", year: "2023", episodes: 12 },
  "90000006": { title: "魔鬼的计谋 第二季", year: "2025", episodes: 12 },
  // A namesake on a series of other years and counts, and a 「第九季」 two episodes off.
  "90000004": { title: "同名综艺：新篇", year: "2019", episodes: 10 },
  "90000005": { title: "同名综艺 第二季", year: "2025", episodes: 14 },
};

/** TMDB series by ID, with their season names (#347). */
const TMDB_SERIES: Record<string, { name: string; seasons: (Season & { name: string })[] }> = {
  "214582": {
    name: "데블스 플랜",
    seasons: [
      { season: 1, episodeCount: 12, airYear: 2023, name: "시즌 1" },
      { season: 2, episodeCount: 12, airYear: 2025, name: "시즌 2" },
      { season: 3, episodeCount: 14, airYear: 2026, name: "데드 어게인" },
    ],
  },
  "999001": {
    name: "同名综艺",
    seasons: [
      { season: 1, episodeCount: 12, airYear: 2023, name: "第 1 季" },
      { season: 2, episodeCount: 12, airYear: 2025, name: "第 2 季" },
    ],
  },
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
  const tmdbId = url.hostname === "api.themoviedb.org" && /\/tv\/(\d+)$/.exec(url.pathname)?.[1];
  const series = tmdbId ? TMDB_SERIES[tmdbId] : undefined;
  if (series) {
    return jsonResponse(request.url, {
      id: Number(tmdbId),
      name: series.name,
      original_name: series.name,
      first_air_date: `${series.seasons[0]!.airYear}-01-01`,
      seasons: series.seasons.map((s) => ({
        season_number: s.season,
        episode_count: s.episodeCount,
        air_date: `${s.airYear}-01-01`,
        name: s.name,
      })),
      external_ids: {},
    });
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
  segment: {
    season: number;
    episodeEnd: number | null;
    baseline: BaselineSourceRow;
    /** The segment's first episode, and its position in the entry; 1 by default. */
    episodeStart?: number;
  },
  options: { locked?: boolean } = {},
) {
  const episodeStart = segment.episodeStart ?? 1;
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
    episodeStart,
    episodeEnd: segment.episodeEnd,
    targetEpisodeStart: episodeStart,
    baseline: segment.baseline,
    nonLinear: false,
    needsReview: false,
  };
  await db
    .insertInto("segments")
    .values({
      association_id: row.id,
      season: segment.season,
      episode_start: episodeStart,
      episode_end: segment.episodeEnd,
      target_episode_start: episodeStart,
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
    await db
      .updateTable("associations")
      .set({ locked: false })
      .where("id", "=", strangerFive)
      .execute();
    const retryAt = now.getTime() + 7 * 24 * 60 * 60_000;
    expect(await enqueueCatalogSeasonRechecks(db, { now: new Date(retryAt - 1) })).toBe(0);
    expect(await enqueueCatalogSeasonRechecks(db, { now: new Date(retryAt) })).toBe(1);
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

// #386: the series' media is itself a later season's Douban entry. It holds the whole series' TMDB
// ID and lists TMDB's seasons, but its own entry stays `S1 / douban`, its own baseline, and the
// series' season-1 entry can't merge in beside it.
const CHEERS_SEASONS: Season[] = [
  { season: 1, episodeCount: 22, airYear: 1982 },
  { season: 2, episodeCount: 22, airYear: 1983 },
  { season: 3, episodeCount: 25, airYear: 1984 },
  { season: 4, episodeCount: 26, airYear: 1985 },
  { season: 5, episodeCount: 26, airYear: 1986 },
  { season: 6, episodeCount: 25, airYear: 1987 },
  { season: 7, episodeCount: 22, airYear: 1988 },
  { season: 8, episodeCount: 26, airYear: 1989 },
  { season: 9, episodeCount: 25, airYear: 1990 },
  { season: 10, episodeCount: 26, airYear: 1991 },
  { season: 11, episodeCount: 28, airYear: 1992 },
];
const DEVILS_PLAN_SEASONS: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2023 },
  { season: 2, episodeCount: 12, airYear: 2025 },
  { season: 3, episodeCount: 14, airYear: 2026 },
];

function seasonSweeps(db: Db, onFetch?: (request: ExternalHttpRequest) => Promise<void>) {
  let clock = new Date("2026-12-12T00:11:00Z");
  const emitted: JobQueueMessage[] = [];
  const worker = createBackgroundWorker({
    db,
    outbound: createFakeOutboundClient({
      async fetchExternal(request) {
        await onFetch?.(request);
        return httpStub(request);
      },
    }),
    queue: {
      async send(message) {
        emitted.push(message);
      },
    },
    config: { jobTypes: [CATALOG_SEASON_RECHECK_JOB_TYPE] },
    now: () => clock,
  });
  return async () => {
    await worker.scheduled(scheduledAt(clock));
    const checks = emitted.splice(0);
    if (checks.length) await worker.queue(queueBatch(checks, clock));
    clock = new Date(clock.getTime() + 15 * 60_000);
    return checks.map((message) => message.payload.associationId as string).sort();
  };
}

describe("a later season's entry on its own series' season 1 (#386)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
  });

  async function setupSeries() {
    const testDb = await createTestDb();
    handles.push(testDb);
    doubanDown = false;
    const db = testDb.writeDb;
    const mediaId = await addMedia(db, {
      title: "魔鬼的计谋",
      year: 2023,
      baseline: "douban",
      seasons: DEVILS_PLAN_SEASONS,
    });
    const entry = await addDouban(db, mediaId, "37662385", {
      season: 1,
      episodeEnd: 14,
      baseline: "douban",
    });
    return { db, mediaId, entry };
  }

  test("checks every season again when the confirmed series ID appears, changes, disappears or returns", async () => {
    const { db, mediaId, entry } = await setupSeries();
    const second = await addDouban(db, mediaId, "90000006", {
      season: 2,
      episodeEnd: 12,
      baseline: "douban",
    });
    const both = [entry, second].sort();
    const sweep = seasonSweeps(db);
    const updateId = db
      .updateTable("associations")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "tmdb")
      .where("is_external_id", "=", true);
    expect(await sweep()).toEqual(both);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 1 }]);
    await addTmdbId(db, mediaId, "movie:214582");
    expect(await sweep()).toEqual([]);
    await updateId.set({ native_id: "tv:214582", status: "delisted" }).execute();
    expect(await sweep()).toEqual([]);
    await updateId.set({ status: "confirmed", needs_review: true }).execute();
    expect(await sweep()).toEqual([]);
    await updateId.set({ needs_review: false }).execute();
    expect(await sweep()).toEqual(both);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 3, baseline: "douban" }]);
    expect(await sweep()).toEqual([entry]);
    expect(await sweep()).toEqual([]);
    await updateId.set({ native_id: "tv:999001" }).execute();
    expect(await sweep()).toEqual(both);
    await updateId.set({ status: "delisted" }).execute();
    expect(await sweep()).toEqual(both);
    await updateId.set({ native_id: "tv:214582", status: "confirmed" }).execute();
    expect(await sweep()).toEqual(both);
    await updateId.set({ locked: true, updated_at: new Date() }).execute();
    expect(await sweep()).toEqual([]);
    const revisions = await db
      .selectFrom("association_revisions")
      .select(["revision_number", "reason", "actor_user_id"])
      .where("association_id", "=", entry)
      .orderBy("revision_number")
      .execute();
    expect(revisions).toMatchObject([
      { revision_number: 1 },
      {
        revision_number: 2,
        reason: expect.stringContaining(CATALOG_SEASON_RECHECK_REASON),
        actor_user_id: null,
      },
    ]);
  });

  test.each([
    ["a different series ID", { native_id: "tv:999001" }],
    ["a withdrawn series ID", { status: "delisted" }],
    ["a disputed series ID", { needs_review: true }],
  ] as const)("discards the placement after %s during the TMDB fetch", async (_case, change) => {
    const { db, mediaId, entry } = await setupSeries();
    await addTmdbId(db, mediaId, "tv:214582");
    const sweep = seasonSweeps(db, async (request) => {
      if (request.url.includes("/tv/214582")) {
        await db
          .updateTable("associations")
          .set(change)
          .where("media_id", "=", mediaId)
          .where("is_external_id", "=", true)
          .execute();
      }
    });
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 1 }]);
    expect(
      await db
        .selectFrom("association_revisions")
        .select("id")
        .where("association_id", "=", entry)
        .execute(),
    ).toHaveLength(1);
    const job = await db
      .selectFrom("background_jobs")
      .select(["status", "result"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "MEDIA_CHANGED", mediaTmdbId: "tv:214582" },
    });
    const now = new Date("2026-12-12T00:26:00Z");
    expect(await enqueueCatalogSeasonRechecks(db, { now })).toBe(1);
  });

  test("locking the entry during the series fetch prevents both the move and the revision", async () => {
    const { db, mediaId, entry } = await setupSeries();
    await addTmdbId(db, mediaId, "tv:214582");
    const sweep = seasonSweeps(db, async (request) => {
      if (request.url.includes("/tv/214582")) {
        await db
          .updateTable("associations")
          .set({ locked: true })
          .where("id", "=", entry)
          .execute();
      }
    });
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 1 }]);
    const revisions = await db
      .selectFrom("association_revisions")
      .select("revision_number")
      .where("association_id", "=", entry)
      .execute();
    expect(revisions).toEqual([{ revision_number: 1 }]);
    expect(await sweep()).toEqual([]);
  });

  test("an ID removed after enqueueing invalidates the job even if restored before the next sweep", async () => {
    const { db, mediaId, entry } = await setupSeries();
    await addTmdbId(db, mediaId, "tv:214582");
    const now = new Date("2026-12-12T00:11:00Z");
    expect(await enqueueCatalogSeasonRechecks(db, { now })).toBe(1);
    await db
      .deleteFrom("associations")
      .where("media_id", "=", mediaId)
      .where("is_external_id", "=", true)
      .execute();
    const requests: string[] = [];
    const sweep = seasonSweeps(db, async (request) => {
      requests.push(request.url);
    });
    expect(await sweep()).toEqual([entry]);
    expect(requests).toEqual([]);
    await addTmdbId(db, mediaId, "tv:214582");
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 3 }]);
  });

  test("a change to the recorded segment without a new revision invalidates a placement in flight", async () => {
    const { db, mediaId, entry } = await setupSeries();
    await addTmdbId(db, mediaId, "tv:214582");
    const sweep = seasonSweeps(db, async (request) => {
      if (request.url.includes("/tv/214582")) {
        await db
          .updateTable("segments")
          .set({ episode_end: 12 })
          .where("association_id", "=", entry)
          .execute();
      }
    });
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 1, episode_end: 12 }]);
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 3, episode_end: 12 }]);
  });

  test("adding a series ID while reading the catalog waits for the next check", async () => {
    const { db, mediaId, entry } = await setupSeries();
    let added = false;
    const sweep = seasonSweeps(db, async (request) => {
      if (!added && request.url.includes("/subject/37662385")) {
        added = true;
        await addTmdbId(db, mediaId, "tv:214582");
      }
    });
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 1 }]);
    expect(await sweep()).toEqual([entry]);
    expect(await segmentsOf(db, entry)).toMatchObject([{ season: 3 }]);
  });

  test("backfills old same-baseline multi-season checks once in bounded batches", async () => {
    const { db, mediaId, entry } = await setupSeries();
    const second = await addDouban(db, mediaId, "90000006", {
      season: 2,
      episodeEnd: 12,
      baseline: "douban",
    });
    const other = await addMedia(db, {
      title: "同名剧",
      year: 2017,
      baseline: "tmdb",
      seasons: NAMESAKE_SEASONS,
    });
    const crossBaseline = await addDouban(db, other, "90000001", {
      season: 1,
      episodeEnd: 10,
      baseline: "douban",
    });
    const sweep = seasonSweeps(db);
    expect(await sweep()).toEqual([entry, second, crossBaseline].sort());
    const oldJobs = await db.selectFrom("background_jobs").select(["id", "payload"]).execute();
    for (const job of oldJobs) {
      await db
        .updateTable("background_jobs")
        .set({ payload: { associationId: job.payload.associationId, rulesVersion: 2 } })
        .where("id", "=", job.id)
        .execute();
    }
    const now = new Date("2026-12-12T00:26:00Z");
    expect(await enqueueCatalogSeasonRechecks(db, { now, batchSize: 1 })).toBe(1);
    expect(await enqueueCatalogSeasonRechecks(db, { now, batchSize: 1 })).toBe(1);
    expect(await enqueueCatalogSeasonRechecks(db, { now, batchSize: 1 })).toBe(0);
    expect(await sweep()).toEqual([entry, second].sort());
    await addTmdbId(db, other, "tv:999001");
    expect(await sweep()).toEqual([]);
  });

  test("moves to the season it is, and the series' first season then merges in; namesakes stay", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = false;
    const now = new Date("2026-12-10T12:41:00.000Z");

    // 1cf8485b: built from 「干杯酒吧 第九季」, then given tv:141 and TMDB's seasons.
    const cheers = await addMedia(db, {
      title: "干杯酒吧",
      year: 1990,
      baseline: "douban",
      seasons: CHEERS_SEASONS,
    });
    await addTmdbId(db, cheers, "tv:141");
    const cheersNine = await addDouban(db, cheers, "20444509", {
      season: 1,
      episodeEnd: 26,
      baseline: "douban",
    });
    // 2bd4a982: 「干杯酒吧 第一季」 on its own.
    const cheersOrphan = await addMedia(db, {
      title: "干杯酒吧 第一季",
      year: 1982,
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 22, airYear: 1982 }],
    });
    const cheersOne = await addDouban(db, cheersOrphan, "1957976", {
      season: 1,
      episodeEnd: 22,
      baseline: "douban",
    });
    // 9d51cb48: built from 「魔鬼的计谋：死亡重启」, then given tv:214582.
    const devils = await addMedia(db, {
      title: "魔鬼的计谋",
      year: 2026,
      baseline: "douban",
      seasons: DEVILS_PLAN_SEASONS,
    });
    await addTmdbId(db, devils, "tv:214582");
    const devilsThree = await addDouban(db, devils, "37662385", {
      season: 1,
      episodeEnd: 14,
      baseline: "douban",
    });
    // afd7508e: 「魔鬼的计谋」's first season on its own.
    const devilsOrphan = await addMedia(db, {
      title: "魔鬼的计谋",
      year: 2023,
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 12, airYear: 2023 }],
    });
    const devilsOne = await addDouban(db, devilsOrphan, "36151602", {
      season: 1,
      episodeEnd: 12,
      baseline: "douban",
    });
    // A namesake of other years and counts, and a 「第二季」 of the right year two episodes off.
    const namesake = await addMedia(db, {
      title: "同名综艺",
      year: 2023,
      baseline: "douban",
      seasons: TMDB_SERIES["999001"]!.seasons.map(({ season, episodeCount, airYear }) => ({
        season,
        episodeCount,
        airYear,
      })),
    });
    await addTmdbId(db, namesake, "tv:999001");
    const otherShow = await addDouban(db, namesake, "90000004", {
      season: 1,
      episodeEnd: 10,
      baseline: "douban",
    });
    const offByTwo = await addDouban(db, namesake, "90000005", {
      season: 1,
      episodeEnd: 14,
      baseline: "douban",
    });

    const merge = (source: string, target: string) =>
      verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: source,
        mediaIdB: target,
        actorUserId: null,
        reason: "test_386",
      });
    // Before: the later season's entry claims season 1 in the series' own baseline.
    expect(await merge(cheersOrphan, cheers)).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });
    expect(await merge(devilsOrphan, devils)).toMatchObject({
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
    expect(
      checks.map((m) => (m.payload as { associationId: string }).associationId).sort(),
    ).toEqual([cheersNine, devilsThree, otherShow, offByTwo].sort());
    await worker.queue(queueBatch(checks, now));

    // TMDB lists 25 episodes in S9: positions kept, the 26th past its count, flagged.
    expect(await segmentsOf(db, cheersNine)).toEqual([
      {
        season: 9,
        episode_start: 1,
        episode_end: 26,
        baseline: "douban",
        non_linear: false,
        needs_review: true,
      },
    ]);
    expect(await segmentsOf(db, devilsThree)).toEqual([
      {
        season: 3,
        episode_start: 1,
        episode_end: 14,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      },
    ]);
    expect(await segmentsOf(db, otherShow)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, offByTwo)).toMatchObject([{ season: 1, baseline: "douban" }]);

    const results = await db
      .selectFrom("background_jobs")
      .select(["payload", "status", "result"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .execute();
    const resultOf = (id: string) =>
      results.find((r) => (r.payload as { associationId: string }).associationId === id);
    expect(resultOf(cheersNine)).toMatchObject({
      status: "completed",
      result: {
        outcome: "moved",
        rulesVersion: CATALOG_SEASON_RULES_VERSION,
        placed: { season: 9, rule: "one_episode_fewer" },
        mediaTmdbId: "tv:141",
      },
    });
    expect(resultOf(devilsThree)).toMatchObject({
      status: "completed",
      result: {
        outcome: "moved",
        placed: { season: 3, rule: "same_year_and_count" },
        mediaTmdbId: "tv:214582",
      },
    });
    expect(resultOf(otherShow)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });
    expect(resultOf(offByTwo)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });

    // The first seasons now merge in, onto S1.
    expect(await merge(cheersOrphan, cheers)).toMatchObject({
      merged: true,
      targetMediaId: cheers,
    });
    expect(await segmentsOf(db, cheersOne)).toMatchObject([
      { season: 1, episode_start: 1, episode_end: 22, baseline: "douban" },
    ]);
    expect(await merge(devilsOrphan, devils)).toMatchObject({
      merged: true,
      targetMediaId: devils,
    });
    expect(await segmentsOf(db, devilsOne)).toMatchObject([
      { season: 1, episode_start: 1, episode_end: 12, baseline: "douban" },
    ]);
  });
  test("a part of an entry one episode longer than its season stays flagged for review", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    doubanDown = false;
    const now = new Date("2026-12-10T12:41:00.000Z");

    const cheers = await addMedia(db, {
      title: "干杯酒吧",
      year: 1990,
      baseline: "douban",
      seasons: CHEERS_SEASONS,
    });
    await addTmdbId(db, cheers, "tv:141");
    // E10–20 of the 26 集 entry: within S9's 25, but which of its episodes TMDB lacks is unknown.
    const part = await addDouban(db, cheers, "20444509", {
      season: 1,
      episodeStart: 10,
      episodeEnd: 20,
      baseline: "douban",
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
    expect(checks.map((m) => (m.payload as { associationId: string }).associationId)).toEqual([
      part,
    ]);
    await worker.queue(queueBatch(checks, now));

    expect(await segmentsOf(db, part)).toEqual([
      {
        season: 9,
        episode_start: 10,
        episode_end: 20,
        baseline: "douban",
        non_linear: false,
        needs_review: true,
      },
    ]);
    const job = await db
      .selectFrom("background_jobs")
      .select(["status", "result"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      status: "completed",
      result: { outcome: "moved", placed: { season: 9, rule: "one_episode_fewer" } },
    });
  });
});
