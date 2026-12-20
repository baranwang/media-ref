import {
  approveChangeRequestInTransaction,
  createChangeRequest,
  type TmdbSeasonStructure,
} from "@media-ref/core";
import type { Db, JsonObject } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #516: 豆瓣 38931172 「奇妙萌可之奇迹公主」 (2026, 26 集) already stands as its own media. The
// request maps it onto tmdb:tv:136915 「奇妙萌可」 (「캐치! 티니핑」) S7, whose official season name
// it is; media holding that TMDB ID already stands, with the series' other Douban seasons. The
// review agent approved it and explained the title_mismatch. Approval onto standing media brings
// no catalog fetch, so the bridge must come from the target media itself.
const TMDB_ID = "tv:136915";
const DOUBAN_ID = "38931172";
const ORPHAN_TITLE = "奇妙萌可之奇迹公主";
const SERIES_TITLE = "奇妙萌可";
const SERIES_ORIGINAL_TITLE = "캐치! 티니핑";
const NOW = new Date("2026-12-19T22:23:44Z");

const SERIES_SEASONS = [2020, 2021, 2022, 2023, 2024, 2025, 2026].map((airYear, i) => ({
  season: i + 1,
  episodeCount: 26,
  airYear,
}));
const STRUCTURE: TmdbSeasonStructure = {
  nativeId: TMDB_ID,
  seasons: SERIES_SEASONS,
  seasonNames: {
    1: "第 1 季",
    2: "第 2 季",
    3: "第 3 季",
    4: "第 4 季",
    5: "第 5 季",
    6: "第 6 季",
    7: ORPHAN_TITLE,
  },
  titles: [SERIES_TITLE, SERIES_ORIGINAL_TITLE],
};
// The parent's Douban seasons 1, 3, 4 and 6.
const PARENT_DOUBAN: Array<[string, number]> = [
  ["35095285", 1],
  ["36753707", 3],
  ["37156496", 4],
  ["37469560", 6],
];

const APPROVED_REVIEW: JsonObject = {
  verdict: "approve",
  concluded: "approve",
  reasons: [
    {
      code: "title_mismatch",
      reason:
        "「奇妙萌可之奇迹公主」是 TMDB tv:136915《奇妙萌可》第 7 季的官方季名；豆瓣条目的动画剧集形态、2026 年份、26 集与该季一致",
    },
  ],
};

interface Scenario {
  /** The orphan media's year, as learned after submission (which would refuse it outright). */
  orphanYear?: number;
  /** Another TMDB ID the orphan media already holds, confirmed. */
  orphanTmdbId?: string;
  reviewAgent?: JsonObject | null;
}

describe("an approved request onto standing media bridges the titles of the media it merges (#516)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function seed(scenario: Scenario = {}) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const orphanYear = 2026;
    const parent = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: SERIES_TITLE,
        original_title: SERIES_ORIGINAL_TITLE,
        year: 2020,
        seasons: JSON.stringify(SERIES_SEASONS),
        created_at: new Date("2026-11-01T00:00:00Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: TMDB_ID,
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
    for (const [nativeId, season] of PARENT_DOUBAN) {
      const row = await db
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "douban",
          native_id: nativeId,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season,
          episode_start: 1,
          episode_end: 26,
          target_episode_start: 1,
          baseline: "tmdb",
        })
        .execute();
    }
    const orphan = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: ORPHAN_TITLE,
        original_title: ORPHAN_TITLE,
        year: orphanYear,
        seasons: JSON.stringify([{ season: 1, episodeCount: 26, airYear: orphanYear }]),
        created_at: new Date("2026-12-01T00:00:00Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const orphanDouban = await db
      .insertInto("associations")
      .values({
        media_id: orphan.id,
        namespace: "douban",
        native_id: DOUBAN_ID,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: orphanDouban.id,
        season: 1,
        episode_start: 1,
        episode_end: 26,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    const userId = "submitter-516";
    await db
      .insertInto("user")
      .values({
        id: userId,
        name: "Submitter",
        email: "submitter-516@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: userId,
      targetExternalKey: `tmdb:${TMDB_ID}`,
      namespace: "douban",
      nativeId: DOUBAN_ID,
      segments: [{ season: 7, episodeStart: 1, targetEpisodeStart: 1, baseline: "tmdb" }],
      initialStatus: "needs_review",
      now: NOW,
    });
    expect(cr.mediaId).toBe(parent.id);
    if (scenario.orphanYear)
      await db
        .updateTable("media")
        .set({
          year: scenario.orphanYear,
          seasons: JSON.stringify([{ season: 1, episodeCount: 26, airYear: scenario.orphanYear }]),
        })
        .where("id", "=", orphan.id)
        .execute();
    if (scenario.orphanTmdbId)
      await db
        .insertInto("associations")
        .values({
          media_id: orphan.id,
          namespace: "tmdb",
          native_id: scenario.orphanTmdbId,
          is_external_id: true,
          status: "confirmed",
        })
        .execute();

    const reviewAgent = scenario.reviewAgent === undefined ? APPROVED_REVIEW : scenario.reviewAgent;
    const evidence: JsonObject = {
      collection: {
        title: ORPHAN_TITLE,
        originalTitle: ORPHAN_TITLE,
        year: scenario.orphanYear ?? orphanYear,
        mediaType: "tv",
        episodeCount: 26,
        aliases: [],
      },
      ...(reviewAgent ? { reviewAgent } : {}),
    };
    // As the review agent approves a request onto standing media: no catalog prefetched.
    const approve = () =>
      db.transaction().execute((trx) =>
        approveChangeRequestInTransaction(trx, {
          changeRequestId: cr.id,
          reviewerUserId: null,
          evidence,
          prefetchedCatalog: null,
          targetTmdbSeasons: STRUCTURE,
          now: NOW,
        }),
      );
    return { db, parentId: parent.id, orphanId: orphan.id, approve };
  }

  async function doubanHolders(db: Db) {
    const rows = await db
      .selectFrom("associations")
      .select("media_id")
      .where("namespace", "=", "douban")
      .where("native_id", "=", DOUBAN_ID)
      .where("status", "!=", "delisted")
      .execute();
    return rows.map((r) => r.media_id);
  }

  async function mergedInto(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.merged_into_media_id;
  }

  test("「奇妙萌可之奇迹公主」 is approved and its media merges into 「奇妙萌可」", async () => {
    const { db, parentId, orphanId, approve } = await seed();
    const result = await approve();
    expect(result.changeRequest.status).toBe("approved");
    expect(result.mediaId).toBe(parentId);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await doubanHolders(db)).toEqual([parentId]);
  });

  test.each<[string, Scenario, string]>([
    ["without the review agent's title_mismatch reason", { reviewAgent: null }, "title_mismatch"],
    [
      "with a reason for another conflict only",
      {
        reviewAgent: {
          ...APPROVED_REVIEW,
          reasons: [{ code: "year_mismatch", reason: "首播年份不同" }],
        },
      },
      "title_mismatch",
    ],
    [
      // A 2018 season fits none of the series' seasons, so its Douban entry has nowhere to go.
      "with the orphan media dated before the series",
      { orphanYear: 2018 },
      "conflicting_catalog_association:douban",
    ],
    [
      "with the orphan media holding another TMDB series",
      { orphanTmdbId: "tv:999999" },
      "conflicting_external_id:tmdb",
    ],
  ])("%s, the merge is still refused", async (_name, scenario, blockReason) => {
    const { db, orphanId, approve } = await seed(scenario);
    await expect(approve()).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      mergeBlockReason: blockReason,
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await doubanHolders(db)).toEqual([orphanId]);
  });
});
