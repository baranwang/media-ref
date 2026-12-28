import type { ScheduledController } from "@cloudflare/workers-types";
import {
  approveChangeRequest,
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  convergeDuplicateMedia,
  createChangeRequest,
  createFakeOutboundClient,
  DOUBAN_API,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// #596: 豆瓣 37246676 「亚森·罗宾 第四季」 (Lupin Season 4, 2026-10-23, 8 集) stands as its own media
// beside 「Lupin」, which holds tv:96677. TMDB lists Part 1 and 2 as S1, 「Part 3」 as S2 and 「Part 4」
// as S3, and has no season 4. The paths other than exploration (catalog-exploration.test.ts): an
// approved request, the retry of a conflict alert, and the season re-check.
const NOW = new Date("2026-12-28T08:00:00Z");
const DOUBAN_ID = "37246676";
const TMDB_ID = "tv:96677";
const TMDB_CONFIG = { accessToken: "test-tmdb-token" };

interface Series {
  part4Name?: string;
  part4From?: string;
}
const seasonsOf = ({ part4Name = "Part 4", part4From = "2026-10-23" }: Series) => [
  { season: 1, name: "第 1 季", count: 10, from: "2021-01-08" },
  { season: 2, name: "Part 3", count: 7, from: "2023-10-05" },
  { season: 3, name: part4Name, count: 8, from: part4From },
];

function stub(series: Series) {
  const seasons = seasonsOf(series);
  const json = (url: string, payload: unknown): ExternalHttpResponse => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    url,
  });
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const url = new URL(request.url);
    if (url.pathname.endsWith(`/subject/${DOUBAN_ID}`))
      return json(request.url, {
        id: DOUBAN_ID,
        title: "亚森·罗宾 第四季",
        original_title: "Lupin Season 4",
        year: "2026",
        is_tv: true,
        episodes_count: 8,
        pubdate: ["2026-10-23(法国)"],
      });
    const path = url.pathname.replace(/^\/3/, "");
    if (path === "/tv/96677")
      return json(request.url, {
        id: 96677,
        name: "Lupin",
        original_name: "Lupin",
        first_air_date: "2021-01-08",
        seasons: seasons.map((s) => ({
          season_number: s.season,
          name: s.name,
          episode_count: s.count,
          air_date: s.from,
        })),
        external_ids: { imdb_id: "tt2531336" },
      });
    if (path.endsWith("/episode/1/external_ids")) return json(request.url, { imdb_id: null });
    const listed = seasons.find((s) => path === `/tv/96677/season/${s.season}`);
    if (listed)
      return json(request.url, {
        episodes: Array.from({ length: listed.count }, (_, i) => ({
          episode_number: i + 1,
          name: `第 ${i + 1} 集`,
          air_date: listed.from,
        })),
      });
    if (request.namespace === "trakt") return json(request.url, []);
    throw new Error(`Unexpected request: ${request.url}`);
  };
}

describe("a season TMDB names by its part (#596)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function seed(series: Series = {}) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const outbound = createFakeOutboundClient({ fetchExternal: stub(series) });
    const addMedia = async (values: {
      baseline: "tmdb" | "douban";
      title: string;
      original_title: string;
      year: number;
      seasons: { season: number; episodeCount: number; airYear: number }[];
    }) =>
      (
        await db
          .insertInto("media")
          .values({ type: "tv", ...values, seasons: JSON.stringify(values.seasons) })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const parentId = await addMedia({
      baseline: "tmdb",
      title: "Lupin",
      original_title: "Lupin",
      year: 2021,
      seasons: seasonsOf(series).map((s) => ({
        season: s.season,
        episodeCount: s.count,
        airYear: Number(s.from.slice(0, 4)),
      })),
    });
    const orphanId = await addMedia({
      baseline: "douban",
      title: "亚森·罗宾 第四季",
      original_title: "Lupin Season 4",
      year: 2026,
      seasons: [{ season: 1, episodeCount: 8, airYear: 2026 }],
    });
    await db
      .insertInto("associations")
      .values({
        media_id: parentId,
        namespace: "tmdb",
        native_id: TMDB_ID,
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
    const entry = await db
      .insertInto("associations")
      .values({
        media_id: orphanId,
        namespace: "douban",
        native_id: DOUBAN_ID,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: entry.id,
        season: 1,
        episode_start: 1,
        episode_end: 8,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    return { db, outbound, parentId, orphanId };
  }

  async function mergedInto(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.merged_into_media_id;
  }

  const entrySegments = (db: Db) =>
    db
      .selectFrom("associations")
      .innerJoin("segments", "segments.association_id", "associations.id")
      .select([
        "associations.media_id",
        "segments.season",
        "segments.episode_start",
        "segments.episode_end",
        "segments.baseline",
      ])
      .where("associations.native_id", "=", DOUBAN_ID)
      .where("associations.status", "!=", "delisted")
      .execute();

  async function requestOnto(db: Db) {
    await db
      .insertInto("user")
      .values({
        id: "reviewer-596",
        name: "Reviewer",
        email: "reviewer-596@example.com",
        emailVerified: true,
        role: "reviewer",
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: "reviewer-596",
      targetExternalKey: `tmdb:${TMDB_ID}`,
      namespace: "douban",
      nativeId: DOUBAN_ID,
      segments: [
        { season: 3, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
      initialStatus: "needs_review",
      now: NOW,
    });
    return cr.id;
  }

  async function recordConflict(db: Db, orphanId: string, parentId: string) {
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphanId,
        status: "open",
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: TMDB_ID,
          claimantMediaId: orphanId,
          otherMediaId: parentId,
          matchedBy: { identityChain: "Lupin Season 4" },
          autoMergeBlockedReason: "premiere_title_season_conflict",
        }),
      })
      .execute();
  }

  /** One sweep of the season re-check: how many entries it queued. */
  async function recheck(db: Db, outbound: ReturnType<typeof createFakeOutboundClient>) {
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { jobTypes: [CATALOG_SEASON_RECHECK_JOB_TYPE] },
      now: () => NOW,
    });
    await worker.scheduled({
      scheduledTime: NOW.getTime(),
      cron: "* * * * *",
      noRetry() {},
    } as ScheduledController);
    return emitted.length;
  }

  const ON_S3 = { season: 3, episode_start: 1, episode_end: 8, baseline: "tmdb" };

  test("an approved request merges the orphan onto S3, where the season re-check leaves it", async () => {
    const { db, outbound, parentId, orphanId } = await seed();
    await approveChangeRequest(db, outbound, {
      changeRequestId: await requestOnto(db),
      reviewerUserId: "reviewer-596",
      now: NOW,
    });
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await entrySegments(db)).toEqual([{ media_id: parentId, ...ON_S3 }]);
    expect(await recheck(db, outbound)).toBe(0);
    expect(await entrySegments(db)).toEqual([{ media_id: parentId, ...ON_S3 }]);
  });

  test("the retry of an open conflict alert merges the orphan onto S3", async () => {
    const { db, outbound, parentId, orphanId } = await seed();
    await recordConflict(db, orphanId, parentId);
    const result = await convergeDuplicateMedia(db, {
      outbound,
      tmdbConfig: TMDB_CONFIG,
      now: NOW,
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await entrySegments(db)).toEqual([{ media_id: parentId, ...ON_S3 }]);
  });

  test("S3 named for another part is still refused on both paths", async () => {
    const { db, outbound, parentId, orphanId } = await seed({ part4Name: "Part 5" });
    await recordConflict(db, orphanId, parentId);
    expect(
      (await convergeDuplicateMedia(db, { outbound, tmdbConfig: TMDB_CONFIG, now: NOW }))
        .mergedCount,
    ).toBe(0);
    await expect(
      approveChangeRequest(db, outbound, {
        changeRequestId: await requestOnto(db),
        reviewerUserId: "reviewer-596",
        now: NOW,
      }),
    ).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      mergeBlockReason: "premiere_title_season_conflict",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});
