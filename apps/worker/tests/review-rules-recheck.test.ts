import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  createAdapterRegistry,
  DELISTED_BY_REVIEW_RULES_REASON,
  REVIEW_RULES_RECHECK_JOB_TYPE,
  REVIEW_RULES_VERSION,
  ensureReviewAgentUser,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type Tier2Adapter,
} from "@media-ref/core";
import type { BaselineSourceRow } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import placeholderTailTmdbSeason from "../../../packages/core/tests/fixtures/variety/placeholder-tail-tmdb-season.json" with { type: "json" };
import { createFakeOutboundClient, premieredOn } from "./bilibili-premiere.ts";

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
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

const MUSHEN_GUIDE = "dfddaf0edb2b48e482ce";
const LOCKED_GUIDE = "aaaabbbbccccddddeeee";

/** Youku's 「带你看《牧神记》」: 610 three-minute 同人 shorts filed as 正片 (#241). */
function youkuOpenApi(url: string): ExternalHttpResponse {
  const parsed = new URL(url);
  const showId = parsed.searchParams.get("show_id");
  if (showId !== MUSHEN_GUIDE && showId !== LOCKED_GUIDE) return jsonResponse(url, []);
  if (parsed.pathname === "/v2/shows/show.json") {
    return jsonResponse(url, {
      id: showId,
      name: "带你看《牧神记》",
      category: "动漫",
      released: "2025-01-11",
    });
  }
  const size = Number(parsed.searchParams.get("count"));
  const from = (Number(parsed.searchParams.get("page")) - 1) * size + 1;
  const total = 610;
  return jsonResponse(url, {
    total: String(total),
    videos: Array.from({ length: Math.max(0, Math.min(size, total - from + 1)) }, (_, i) => ({
      id: `XGUIDE${from + i}`,
      seq: String(from + i),
      title: `带你看《牧神记》 第${from + i}话`,
      duration: "179.00",
      published: "2025-01-11 10:00:00",
    })),
  });
}

function bilibiliSeason(url: string, id: number, title: string, count: number, ms: number) {
  return jsonResponse(url, {
    code: 0,
    message: "success",
    result: {
      season_id: id,
      title,
      type: 4,
      ...premieredOn("2024-10-27 10:00:00"),
      episodes: Array.from({ length: count }, (_, i) => ({
        id: id * 1000 + i,
        title: String(i + 1),
        long_title: `第${i + 1}话`,
        badge: "",
        badge_type: 0,
        section_type: 0,
        duration: ms,
      })),
    },
  });
}

/** A variety season whose episodes carry `label(i)` as their long title (#327). */
function bilibiliVariety(url: string, id: number, title: string, labels: readonly string[]) {
  return jsonResponse(url, {
    code: 0,
    message: "success",
    result: {
      season_id: id,
      title,
      type: 4,
      ...premieredOn("2021-10-15 20:00:00"),
      episodes: labels.map((label, i) => ({
        id: id * 1000 + i,
        title: String(i + 1),
        long_title: label,
        badge: "",
        badge_type: 0,
        section_type: 0,
        duration: 2_700_000,
      })),
    },
  });
}

/** 一年一度喜剧大赛第1季 as iQIYI files it: 27 broadcast parts, 第1期上(一) … 第12期下. */
const COMEDY_BROADCAST = [
  "第1期上(一)",
  "第1期上(二)",
  "第1期下",
  ...Array.from({ length: 10 }, (_, i) => [`第${i + 2}期上`, `第${i + 2}期下`]).flat(),
  "第12期上(一)",
  "第12期上(二)",
  "第12期上(三)",
  "第12期下",
];

let transient = true;

function httpStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (url.includes("season_id=45972") || url.includes("season_id=45974")) {
    const id = url.includes("season_id=45972") ? 45972 : 45974;
    return bilibiliVariety(url, id, "一年一度喜剧大赛第1季", COMEDY_BROADCAST);
  }
  if (url.includes("season_id=45973")) {
    return bilibiliVariety(url, 45973, "一年一度喜剧大赛 纯享版", [
      "《父亲的葬礼》",
      "《时间都去哪儿了》",
      "《偷感情的人》",
      "《一路向北》",
    ]);
  }
  if (request.namespace === "youku" && url.startsWith("https://openapi.youku.com/v2/")) {
    return youkuOpenApi(url);
  }
  // 牧神记 itself: twenty-minute episodes, as TMDB lists them.
  if (url.includes("season_id=45969")) return bilibiliSeason(url, 45969, "牧神记", 111, 1_200_000);
  // A plain title over three-minute entries against TMDB's twenty minutes.
  if (url.includes("season_id=45970")) return bilibiliSeason(url, 45970, "牧神记", 111, 180_000);
  if (url.includes("season_id=45971")) {
    if (transient) return jsonResponse(url, { code: -500, message: "busy" }, 503);
    return bilibiliSeason(url, 45971, "牧神记 速看", 111, 1_200_000);
  }
  if (request.namespace === "tmdb" && url.includes("/tv/236534/season/1")) {
    // TMDB down at first: the runtime rule waits for a successful read instead of passing.
    if (transient) return jsonResponse(url, { status_message: "busy" }, 503);
    return jsonResponse(url, {
      episodes: Array.from({ length: 115 }, (_, i) => ({
        episode_number: i + 1,
        name: `第${i + 1}集`,
        air_date: "2024-10-27",
        runtime: 20,
      })),
    });
  }
  // The show's own season names, read before a title marker takes a page down (#621).
  if (request.namespace === "tmdb" && /\/tv\/236534\?/.test(url)) {
    return jsonResponse(url, {
      id: 236534,
      name: "牧神记",
      first_air_date: "2024-10-27",
      seasons: [{ season_number: 1, name: "第 1 季", episode_count: 115, air_date: "2024-10-27" }],
      external_ids: {},
    });
  }
  throw new Error(`Unexpected request: ${request.namespace} ${url}`);
}

describe("review rules re-check of confirmed associations (#296)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
  });

  test("takes down a confirmed fan guide once per rules version, leaving the feature alone", async () => {
    const testDb: TestDbHandle = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    transient = true;
    const now = new Date("2026-12-04T00:07:00.000Z");

    const addMedia = async (title: string, baseline: BaselineSourceRow, year: number) =>
      (
        await db
          .insertInto("media")
          .values({
            type: "tv",
            title,
            year,
            baseline,
            seasons: JSON.stringify([{ season: 1, episodeCount: baseline === "tmdb" ? 115 : 52 }]),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const addPage = async (input: {
      mediaId: string;
      namespace: "bilibili" | "youku";
      nativeId: string;
      baseline: BaselineSourceRow;
      episodeStart: number;
      episodeEnd: number | null;
      targetEpisodeStart: number;
      locked?: boolean;
    }) => {
      const variant = await db
        .insertInto("variants")
        .values({ media_id: input.mediaId, platform: input.namespace, description: input.nativeId })
        .returning("id")
        .executeTakeFirstOrThrow();
      const association = await db
        .insertInto("associations")
        .values({
          media_id: input.mediaId,
          namespace: input.namespace,
          native_id: input.nativeId,
          variant_id: variant.id,
          status: "confirmed",
          locked: input.locked ?? false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const segment = {
        season: 1,
        episodeStart: input.episodeStart,
        episodeEnd: input.episodeEnd,
        targetEpisodeStart: input.targetEpisodeStart,
        baseline: input.baseline,
        nonLinear: false,
        needsReview: false,
      };
      await db
        .insertInto("segments")
        .values({
          association_id: association.id,
          season: 1,
          episode_start: input.episodeStart,
          episode_end: input.episodeEnd,
          target_episode_start: input.targetEpisodeStart,
          baseline: input.baseline,
        })
        .execute();
      const revision = await db
        .insertInto("association_revisions")
        .values({
          association_id: association.id,
          revision_number: 1,
          variant_id: variant.id,
          status: "confirmed",
          segments: JSON.stringify([segment]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("associations")
        .set({ current_revision_id: revision.id })
        .where("id", "=", association.id)
        .execute();
      return association.id;
    };

    // The parent series with its TMDB ID and the Bilibili feature.
    const parent = await addMedia("牧神记", "tmdb", 2024);
    await db
      .insertInto("associations")
      .values({
        media_id: parent,
        namespace: "tmdb",
        native_id: "tv:236534",
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();
    const feature = await addPage({
      mediaId: parent,
      namespace: "bilibili",
      nativeId: "ss45969",
      baseline: "tmdb",
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
    });
    // Plain title, three-minute entries: the duration rule against TMDB's runtime.
    const shortCuts = await addPage({
      mediaId: parent,
      namespace: "bilibili",
      nativeId: "ss45970",
      baseline: "tmdb",
      episodeStart: 1,
      episodeEnd: 52,
      targetEpisodeStart: 1,
    });
    // Its fetch fails for now: nothing changes until a read succeeds.
    const unreachable = await addPage({
      mediaId: parent,
      namespace: "bilibili",
      nativeId: "ss45971",
      baseline: "tmdb",
      episodeStart: 53,
      episodeEnd: 104,
      targetEpisodeStart: 53,
    });
    // 年番2 as production has it: Douban baseline, the Youku guide at positions 53 on.
    const annual2 = await addMedia("牧神记 年番2", "douban", 2025);
    const guide = await addPage({
      mediaId: annual2,
      namespace: "youku",
      nativeId: MUSHEN_GUIDE,
      baseline: "douban",
      episodeStart: 1,
      episodeEnd: 52,
      targetEpisodeStart: 53,
    });
    // A locked association is never taken down by a sweep (ADR 0004 §3).
    const annual3 = await addMedia("牧神记 年番3", "douban", 2026);
    const locked = await addPage({
      mediaId: annual3,
      namespace: "youku",
      nativeId: LOCKED_GUIDE,
      baseline: "douban",
      episodeStart: 1,
      episodeEnd: 52,
      targetEpisodeStart: 105,
      locked: true,
    });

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
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => clock,
    });
    const run = async (at: Date) => {
      clock = at;
      await worker.scheduled(scheduledAt(at));
      const rechecks = emitted.splice(0).filter((m) => m.jobType === REVIEW_RULES_RECHECK_JOB_TYPE);
      if (rechecks.length > 0) await worker.queue(queueBatch(rechecks, at));
      return rechecks.map((m) => (m.payload as { associationId: string }).associationId).sort();
    };

    // Platform demands the guide and the feature fulfilled.
    const fulfilledDemand = async (mediaId: string) =>
      (
        await db
          .insertInto("demands")
          .values({
            media_id: mediaId,
            season: 1,
            namespace_group: "platform",
            status: "fulfilled",
            next_eligible_at: new Date("2026-12-31T00:00:00Z"),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const annual2Demand = await fulfilledDemand(annual2);
    const parentDemand = await fulfilledDemand(parent);

    // The revisions and media each check reads; a delist writes a newer revision.
    const checked = new Map(
      (
        await db
          .selectFrom("associations")
          .select(["id", "current_revision_id", "media_id"])
          .execute()
      ).map((r) => [r.id, r]),
    );

    // Off the sweep's minute nothing is queued.
    expect(await run(new Date(now.getTime() - 60_000))).toEqual([]);
    expect(await run(now)).toEqual([feature, shortCuts, unreachable, guide].sort());

    const status = async () =>
      new Map(
        (await db.selectFrom("associations").select(["id", "status"]).execute()).map((r) => [
          r.id,
          r.status,
        ]),
      );
    let statuses = await status();
    expect(statuses.get(guide)).toBe("delisted");
    // Its demand opens again, explorable now; the feature still covers the parent's.
    const demands = new Map(
      (await db.selectFrom("demands").select(["id", "status", "next_eligible_at"]).execute()).map(
        (d) => [d.id, d],
      ),
    );
    expect(demands.get(annual2Demand)).toMatchObject({ status: "open" });
    expect(demands.get(annual2Demand)!.next_eligible_at.getTime()).toBeLessThanOrEqual(
      now.getTime(),
    );
    expect(demands.get(parentDemand)?.status).toBe("fulfilled");
    // Their platform or TMDB read failed: nothing changes until a read succeeds.
    expect(statuses.get(shortCuts)).toBe("confirmed");
    expect(statuses.get(feature)).toBe("confirmed");
    expect(statuses.get(unreachable)).toBe("confirmed");
    expect(statuses.get(locked)).toBe("confirmed");

    const jobs = async () =>
      db
        .selectFrom("background_jobs")
        .select(["dedupe_key", "status", "result"])
        .where("job_type", "=", REVIEW_RULES_RECHECK_JOB_TYPE)
        .execute();
    // The key ends with a digest of the segments; compare what precedes it.
    const keyOf = (id: string) =>
      `${REVIEW_RULES_RECHECK_JOB_TYPE}:v${REVIEW_RULES_VERSION}:${id}:${checked.get(id)?.current_revision_id ?? "none"}:${checked.get(id)?.media_id}:`;
    const stem = (key: string | null) => (key ?? "").slice(0, (key ?? "").lastIndexOf(":") + 1);
    let rows = await jobs();
    expect(rows.map((j) => stem(j.dedupe_key)).sort()).toEqual(
      [feature, shortCuts, unreachable, guide].map((id) => keyOf(id)).sort(),
    );
    for (const id of [feature, shortCuts, unreachable]) {
      expect(rows.find((j) => stem(j.dedupe_key) === keyOf(id))?.status).toBe("pending");
    }

    // The failed reads are retried by their own jobs and judged once they succeed.
    transient = false;
    const later = new Date(now.getTime() + 60_000);
    clock = later;
    await worker.scheduled(scheduledAt(later));
    const retried = emitted.splice(0).filter((m) => m.jobType === REVIEW_RULES_RECHECK_JOB_TYPE);
    expect(
      retried.map((m) => (m.payload as { associationId: string }).associationId).sort(),
    ).toEqual([feature, shortCuts, unreachable].sort());
    await worker.queue(queueBatch(retried, later));
    statuses = await status();
    expect(statuses.get(shortCuts)).toBe("delisted");
    expect(statuses.get(unreachable)).toBe("delisted");
    expect(statuses.get(feature)).toBe("confirmed");
    expect(statuses.get(locked)).toBe("confirmed");

    const revisions = await db
      .selectFrom("association_revisions")
      .select(["association_id", "revision_number", "status", "reason", "segments"])
      .where("status", "=", "delisted")
      .execute();
    expect(revisions).toHaveLength(3);
    const guideRevision = revisions.find((r) => r.association_id === guide)!;
    expect(guideRevision).toMatchObject({ revision_number: 2, status: "delisted" });
    expect(guideRevision.reason).toBe(
      `${DELISTED_BY_REVIEW_RULES_REASON}: derivative_work_title: 「带你看《牧神记》」 has 带你看`,
    );
    expect(guideRevision.segments).toMatchObject([
      { season: 1, episodeStart: 1, episodeEnd: 52, targetEpisodeStart: 53, baseline: "douban" },
    ]);
    expect(revisions.find((r) => r.association_id === shortCuts)?.reason).toMatch(
      new RegExp(`^${DELISTED_BY_REVIEW_RULES_REASON}: episode_duration_too_short: `),
    );
    // Nothing marks the platform as searched and empty: exploration may still find the feature.
    expect(await db.selectFrom("platform_checks").selectAll().execute()).toEqual([]);
    rows = await jobs();
    expect(
      rows.find((j) => stem(j.dedupe_key) === keyOf(feature))?.result as Record<string, unknown>,
    ).toMatchObject({ outcome: "still_valid", rulesVersion: REVIEW_RULES_VERSION });

    // Each revision is checked once per rules version: the next sweep queues nothing.
    expect(await run(new Date(now.getTime() + 15 * 60_000))).toEqual([]);

    // A newer revision of a checked association (a segment correction) gets its own check.
    const variantId = (
      await db
        .selectFrom("association_revisions")
        .select("variant_id")
        .where("id", "=", checked.get(feature)!.current_revision_id!)
        .executeTakeFirstOrThrow()
    ).variant_id;
    const corrected = await db
      .insertInto("association_revisions")
      .values({
        association_id: feature,
        revision_number: 2,
        variant_id: variantId,
        status: "confirmed",
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("associations")
      .set({ current_revision_id: corrected.id })
      .where("id", "=", feature)
      .execute();
    expect(await run(new Date(now.getTime() + 30 * 60_000))).toEqual([feature]);
    expect((await status()).get(feature)).toBe("confirmed");

    // A merge that moves a checked association onto another media gets it checked there too.
    const mergeTarget = await addMedia("牧神记", "tmdb", 2024);
    await db
      .updateTable("associations")
      .set({ media_id: mergeTarget })
      .where("id", "=", feature)
      .execute();
    expect(await run(new Date(now.getTime() + 45 * 60_000))).toEqual([feature]);
    expect((await status()).get(feature)).toBe("confirmed");
    expect(await run(new Date(now.getTime() + 60 * 60_000))).toEqual([]);

    // So does a placement that rewrites its segments in place (a rebase onto TMDB numbering).
    await db
      .updateTable("segments")
      .set({ episode_end: 52 })
      .where("association_id", "=", feature)
      .execute();
    expect(await run(new Date(now.getTime() + 75 * 60_000))).toEqual([feature]);
    expect((await status()).get(feature)).toBe("confirmed");
  });

  test("keeps the approval's catalog titles after a segment correction", async () => {
    const testDb: TestDbHandle = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    transient = false;
    const now = new Date("2026-12-04T00:07:00.000Z");

    // The catalog itself is the guide (its accepted title carries 带你看), so the marker is its own.
    const mediaId = (
      await db
        .insertInto("media")
        .values({
          type: "tv",
          title: "牧神记 导览",
          year: 2025,
          baseline: "douban",
          seasons: JSON.stringify([{ season: 1, episodeCount: 610 }]),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const variant = await db
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "youku", description: MUSHEN_GUIDE })
      .returning("id")
      .executeTakeFirstOrThrow();
    const association = await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "youku",
        native_id: MUSHEN_GUIDE,
        variant_id: variant.id,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const segment = {
      season: 1,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "douban" as const,
      nonLinear: false,
      needsReview: false,
    };
    const changeRequest = await db
      .insertInto("change_requests")
      .values({
        status: "approved",
        submitter_user_id: await ensureReviewAgentUser(db),
        media_id: mediaId,
        target_external_key: `media:${mediaId}`,
        namespace: "youku",
        raw_native_id: MUSHEN_GUIDE,
        native_id: MUSHEN_GUIDE,
        segments: JSON.stringify([segment]),
        evidence: JSON.stringify({ catalog: { title: "带你看《牧神记》", aliases: [] } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: association.id,
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    const approval = await db
      .insertInto("association_revisions")
      .values({
        association_id: association.id,
        revision_number: 1,
        variant_id: variant.id,
        status: "confirmed",
        change_request_id: changeRequest.id,
        segments: JSON.stringify([segment]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // A segment correction: no request of its own, the approval kept through restored_from.
    const correction = await db
      .insertInto("association_revisions")
      .values({
        association_id: association.id,
        revision_number: 2,
        variant_id: variant.id,
        status: "confirmed",
        change_request_id: null,
        restored_from_revision_id: approval.id,
        segments: JSON.stringify([segment]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("associations")
      .set({ current_revision_id: correction.id })
      .where("id", "=", association.id)
      .execute();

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
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => now,
    });
    await worker.scheduled(scheduledAt(now));
    const rechecks = emitted.filter((m) => m.jobType === REVIEW_RULES_RECHECK_JOB_TYPE);
    expect(rechecks).toHaveLength(1);
    await worker.queue(queueBatch(rechecks, now));

    const row = await db
      .selectFrom("associations")
      .select("status")
      .where("id", "=", association.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("confirmed");
    const job = await db
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", REVIEW_RULES_RECHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job.result).toMatchObject({ outcome: "still_valid" });
  });

  test("takes down a regular broadcast confirmed on the show's 纯享版 (#327)", async () => {
    const testDb: TestDbHandle = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    transient = false;
    const now = new Date("2026-12-07T00:07:00.000Z");

    const addPage = async (mediaTitle: string, nativeId: string, episodeCount: number) => {
      const mediaId = (
        await db
          .insertInto("media")
          .values({
            type: "tv",
            title: mediaTitle,
            year: 2021,
            baseline: "douban",
            seasons: JSON.stringify([{ season: 1, episodeCount }]),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const variant = await db
        .insertInto("variants")
        .values({ media_id: mediaId, platform: "bilibili", description: nativeId })
        .returning("id")
        .executeTakeFirstOrThrow();
      const association = await db
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "bilibili",
          native_id: nativeId,
          variant_id: variant.id,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const segment = {
        season: 1,
        episodeStart: 1,
        episodeEnd: null,
        targetEpisodeStart: 1,
        baseline: "douban" as const,
        nonLinear: false,
        needsReview: false,
      };
      await db
        .insertInto("segments")
        .values({
          association_id: association.id,
          season: 1,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: "douban",
        })
        .execute();
      const revision = await db
        .insertInto("association_revisions")
        .values({
          association_id: association.id,
          revision_number: 1,
          variant_id: variant.id,
          status: "confirmed",
          segments: JSON.stringify([segment]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("associations")
        .set({ current_revision_id: revision.id })
        .where("id", "=", association.id)
        .execute();
      return association.id;
    };
    // The regular broadcast on the 纯享版's media, the 纯享 cut itself there, and the regular
    // broadcast on the regular show.
    const wrong = await addPage("一年一度喜剧大赛·纯享版", "ss45972", 73);
    const pure = await addPage("一年一度喜剧大赛·纯享版", "ss45973", 73);
    const regular = await addPage("一年一度喜剧大赛", "ss45974", 12);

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
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => now,
    });
    await worker.scheduled(scheduledAt(now));
    const rechecks = emitted.filter((m) => m.jobType === REVIEW_RULES_RECHECK_JOB_TYPE);
    expect(rechecks).toHaveLength(3);
    await worker.queue(queueBatch(rechecks, now));

    const statuses = new Map(
      (await db.selectFrom("associations").select(["id", "status"]).execute()).map((r) => [
        r.id,
        r.status,
      ]),
    );
    expect(statuses.get(wrong)).toBe("delisted");
    expect(statuses.get(pure)).toBe("confirmed");
    expect(statuses.get(regular)).toBe("confirmed");
    const revision = await db
      .selectFrom("association_revisions")
      .select("reason")
      .where("association_id", "=", wrong)
      .where("status", "=", "delisted")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toMatch(
      new RegExp(
        `^${DELISTED_BY_REVIEW_RULES_REASON}: catalog_extra_cut: 「一年一度喜剧大赛·纯享版」`,
      ),
    );
  });

  // #359: 王牌对王牌 S7's 24 iQIYI parts (第1期(一)(二) …), linearly mapped to S7 E1–open by change
  // request 03e3d087 before the gate held such mappings (#354). Collection and TMDB season as live.
  test("takes down parts of one installment linearly mapped to separate catalog episodes (#359)", async () => {
    const testDb: TestDbHandle = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-12-08T00:07:00.000Z");
    const sample = placeholderTailTmdbSeason["iqiyi:4722049533329101"];
    const parts = sample.episodes as [string, string, string][];
    type CatalogRow = [number, string | null, string | null];
    const tmdbSeason = sample.catalogEpisodes as CatalogRow[];
    // Each media below needs a TMDB ID of its own; all of them list 王牌对王牌's S7.
    const tmdbIds = [sample.tmdb.slice("tmdb:tv:".length), "88581", "88582"] as const;

    // Every album below lists the same 24 parts.
    const iqiyi: Tier2Adapter<"iqiyi"> = {
      namespace: "iqiyi",
      tier: 2,
      parseInput: (raw) => ({ kind: "album", id: raw, canonicalId: raw }),
      canonicalize: async (raw) => raw,
      async fetchCollection(canonicalId) {
        return {
          status: "found",
          info: {
            namespace: "iqiyi",
            canonicalId,
            title: sample.title,
            year: sample.year,
            mediaType: "tv",
            featureEpisodeCount: parts.length,
            featureEpisodes: parts.map(([title, longTitle, airDate], i) => ({
              index: i + 1,
              title,
              longTitle,
              airDate,
            })),
          },
        };
      },
    };
    const tmdbEpisodes = (rows: readonly CatalogRow[]) =>
      rows.map(([episode, name, airDate]) => ({
        episode_number: episode,
        name,
        air_date: airDate,
        runtime: null,
      }));
    const tmdbStub = (request: ExternalHttpRequest): ExternalHttpResponse => {
      const url = request.url;
      if (tmdbIds.some((id) => url.includes(`/tv/${id}/season/${sample.season}`))) {
        return jsonResponse(url, { episodes: tmdbEpisodes(tmdbSeason) });
      }
      // A show whose TMDB season names each part as iQIYI does.
      if (url.includes("/tv/990001/season/1")) {
        return jsonResponse(url, {
          episodes: tmdbEpisodes(parts.map(([title, , airDate], i) => [i + 1, title, airDate])),
        });
      }
      throw new Error(`Unexpected request: ${request.namespace} ${url}`);
    };

    const addMedia = async (input: {
      title: string;
      baseline: BaselineSourceRow;
      season: number;
      episodeCount: number;
      tmdb?: string;
    }) => {
      const mediaId = (
        await db
          .insertInto("media")
          .values({
            type: "tv",
            title: input.title,
            year: 2016,
            baseline: input.baseline,
            seasons: JSON.stringify([
              { season: input.season, episodeCount: input.episodeCount, airYear: sample.airYear },
            ]),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      if (input.tmdb) {
        await db
          .insertInto("associations")
          .values({
            media_id: mediaId,
            namespace: "tmdb",
            native_id: input.tmdb,
            status: "confirmed",
            is_external_id: true,
            source: "sync",
          })
          .execute();
      }
      return mediaId;
    };
    const addAlbum = async (input: {
      mediaId: string;
      nativeId: string;
      season: number;
      baseline: BaselineSourceRow;
      nonLinear?: boolean;
      approvalEvidence?: unknown;
    }) => {
      const variant = await db
        .insertInto("variants")
        .values({ media_id: input.mediaId, platform: "iqiyi", description: input.nativeId })
        .returning("id")
        .executeTakeFirstOrThrow();
      const association = await db
        .insertInto("associations")
        .values({
          media_id: input.mediaId,
          namespace: "iqiyi",
          native_id: input.nativeId,
          variant_id: variant.id,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const segment = {
        season: input.season,
        episodeStart: 1,
        episodeEnd: null,
        targetEpisodeStart: 1,
        baseline: input.baseline,
        nonLinear: input.nonLinear ?? false,
        needsReview: false,
      };
      await db
        .insertInto("segments")
        .values({
          association_id: association.id,
          season: input.season,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: input.baseline,
          non_linear: input.nonLinear ?? false,
        })
        .execute();
      const changeRequest = input.approvalEvidence
        ? await db
            .insertInto("change_requests")
            .values({
              status: "approved",
              submitter_user_id: await ensureReviewAgentUser(db),
              media_id: input.mediaId,
              target_external_key: `media:${input.mediaId}`,
              namespace: "iqiyi",
              raw_native_id: input.nativeId,
              native_id: input.nativeId,
              segments: JSON.stringify([segment]),
              evidence: JSON.stringify(input.approvalEvidence),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        : null;
      const revision = await db
        .insertInto("association_revisions")
        .values({
          association_id: association.id,
          revision_number: 1,
          variant_id: variant.id,
          status: "confirmed",
          change_request_id: changeRequest?.id ?? null,
          segments: JSON.stringify([segment]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("associations")
        .set({ current_revision_id: revision.id })
        .where("id", "=", association.id)
        .execute();
      return association.id;
    };
    const wangpaiSeason = async (title: string, tmdbId: string) =>
      addMedia({
        title,
        baseline: "tmdb",
        season: sample.season,
        episodeCount: tmdbSeason.length,
        tmdb: `tv:${tmdbId}`,
      });

    // The live mapping: TMDB counts one episode per installment (27 listed, 13..27 placeholders).
    const wrong = await addAlbum({
      mediaId: await wangpaiSeason(sample.media, tmdbIds[0]),
      nativeId: "4722049533329101",
      season: sample.season,
      baseline: "tmdb",
    });
    // The same parts mapped non-linearly.
    const nonLinear = await addAlbum({
      mediaId: await wangpaiSeason(`${sample.media} 非线性`, tmdbIds[1]),
      nativeId: "4722049533329102",
      season: sample.season,
      baseline: "tmdb",
      nonLinear: true,
    });
    // Approved by the review agent over the gate's own segment_split_installment_entries.
    const overridden = await addAlbum({
      mediaId: await wangpaiSeason(`${sample.media} 已复核`, tmdbIds[2]),
      nativeId: "4722049533329103",
      season: sample.season,
      baseline: "tmdb",
      approvalEvidence: {
        catalog: { title: sample.media, aliases: [] },
        gate: { conflicts: [{ step: 2, code: "segment_split_installment_entries" }] },
      },
    });
    // Catalogs that list the parts: TMDB titles naming them, and 豆瓣's count of exactly 24.
    const byTitle = await addAlbum({
      mediaId: await addMedia({
        title: `${sample.media} 按标题`,
        baseline: "tmdb",
        season: 1,
        episodeCount: 24,
        tmdb: "tv:990001",
      }),
      nativeId: "4722049533329104",
      season: 1,
      baseline: "tmdb",
    });
    const byCount = await addAlbum({
      mediaId: await addMedia({
        title: `${sample.media} 豆瓣`,
        baseline: "douban",
        season: 1,
        episodeCount: 24,
      }),
      nativeId: "4722049533329105",
      season: 1,
      baseline: "douban",
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({ fetchExternal: tmdbStub }),
      adapterRegistry: createAdapterRegistry([iqiyi]),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        defaultRetryDelayMs: 0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => now,
    });
    await worker.scheduled(scheduledAt(now));
    const rechecks = emitted.filter((m) => m.jobType === REVIEW_RULES_RECHECK_JOB_TYPE);
    expect(rechecks).toHaveLength(5);
    await worker.queue(queueBatch(rechecks, now));

    const statuses = new Map(
      (await db.selectFrom("associations").select(["id", "status"]).execute()).map((r) => [
        r.id,
        r.status,
      ]),
    );
    expect(statuses.get(wrong)).toBe("delisted");
    for (const id of [nonLinear, overridden, byTitle, byCount]) {
      expect(statuses.get(id)).toBe("confirmed");
    }
    const revision = await db
      .selectFrom("association_revisions")
      .select("reason")
      .where("association_id", "=", wrong)
      .where("status", "=", "delisted")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain(
      `${DELISTED_BY_REVIEW_RULES_REASON}: segment_split_installment_entries: Platform entries 第1期(一), 第1期(二)`,
    );
    expect(revision.reason).toContain("S7E1, S7E2");
    const results = await db
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", REVIEW_RULES_RECHECK_JOB_TYPE)
      .execute();
    expect(
      results
        .map((j) => (j.result as { outcome?: string }).outcome)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["delisted", "still_valid", "still_valid", "still_valid", "still_valid"]);
  });
});
