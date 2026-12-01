import { createAdapterRegistry, createFakeOutboundClient } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createApiApp } from "../src/lib.ts";
import { createRpcClients, expectRpcError, signUpUser, TEST_BASE_URL } from "./rpc-helpers.ts";

// #241: 《牧神记》 is one TMDB season (tv:236534 S1, 115 episodes from 2024) that Douban splits into
// yearly 年番 of 52 episodes. 年番1 (36576581) is on the parent from S1 E1 with no end; 年番2
// (37449251) and 年番3 (37463721) became Douban-baseline orphans on their own season 1.

const handles: TestDbHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

async function insertDouban(
  db: Db,
  mediaId: string,
  nativeId: string,
  segment: { episodeEnd: number | null; baseline: "tmdb" | "douban" },
) {
  const association = await db
    .insertInto("associations")
    .values({ media_id: mediaId, namespace: "douban", native_id: nativeId, status: "confirmed" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: association.id,
      season: 1,
      episode_start: 1,
      episode_end: segment.episodeEnd,
      target_episode_start: 1,
      baseline: segment.baseline,
    })
    .execute();
  return association.id;
}

async function insertOrphan(db: Db, title: string, year: number) {
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title,
      original_title: title,
      year,
      seasons: JSON.stringify([{ season: 1, episodeCount: 52, airYear: year }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return orphan.id;
}

async function setup() {
  const testDb = await createTestDb();
  handles.push(testDb);
  const db = testDb.writeDb;
  const outbound = createFakeOutboundClient({
    fetchExternal: (request) => {
      throw new Error(`Unexpected outbound request: ${request.url}`);
    },
  });
  const app = createApiApp({
    dbRead: testDb.readDb,
    dbWrite: db,
    outbound,
    adapterRegistry: createAdapterRegistry(),
    config: {
      baseUrl: TEST_BASE_URL,
      authSecret: "test-secret-for-media-ref-annual-episode-range-0123456789abcdef",
    },
  });
  const reviewer = await signUpUser(app, outbound, {
    email: "reviewer@example.com",
    password: "StrongPassword123!",
    name: "Reviewer",
  });
  await db
    .updateTable("user")
    .set({ role: "reviewer" })
    .where("id", "=", reviewer.userId)
    .execute();

  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "牧神记",
      original_title: "牧神记",
      year: 2024,
      seasons: JSON.stringify([{ season: 1, episodeCount: 115, airYear: 2024 }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const year1 = await insertDouban(db, parent.id, "36576581", {
    episodeEnd: null,
    baseline: "tmdb",
  });
  const year2Media = await insertOrphan(db, "牧神记 年番2", 2025);
  const year2 = await insertDouban(db, year2Media, "37449251", {
    episodeEnd: 52,
    baseline: "douban",
  });
  const year3Media = await insertOrphan(db, "牧神记 年番3", 2026);
  const year3 = await insertDouban(db, year3Media, "37463721", {
    episodeEnd: 52,
    baseline: "douban",
  });
  const segmentsOf = (associationId: string) =>
    db
      .selectFrom("segments")
      .select([
        "season",
        "episode_start",
        "episode_end",
        "target_episode_start",
        "baseline",
        "needs_review",
      ])
      .where("association_id", "=", associationId)
      .execute();
  return {
    db,
    rpc: createRpcClients(app, { cookie: reviewer.cookie }),
    parentId: parent.id,
    year1,
    year2,
    year2Media,
    year3,
    year3Media,
    segmentsOf,
  };
}

describe("年番 numbered on in one TMDB season (#241)", () => {
  test("bounds 年番1, then merges 年番2 and 年番3 onto S1 E53–104 and E105–156", async () => {
    const ctx = await setup();

    // 年番1 claims the whole season from E1: bound it to its own 52 episodes first.
    const bounded = await ctx.rpc.reviewer.moveAssociationSegments({
      associationId: ctx.year1,
      fromSeason: 1,
      toSeason: 1,
      reason: "年番1 is 牧神记 第1-52集; 年番2 starts at E53 (#241)",
      episodeRange: { episodeStart: 1, episodeEnd: 52 },
    });
    expect(bounded.movedSegmentCount).toBe(1);
    expect(await ctx.segmentsOf(ctx.year1)).toEqual([
      {
        season: 1,
        episode_start: 1,
        episode_end: 52,
        target_episode_start: 1,
        baseline: "tmdb",
        needs_review: false,
      },
    ]);

    const merged2 = await ctx.rpc.reviewer.mergeMedia({
      sourceMediaId: ctx.year2Media,
      targetMediaId: ctx.parentId,
      reason: "牧神记 年番2 is 第53-104集 of TMDB S1",
      targetSeason: 1,
      targetEpisodeStart: 53,
    });
    expect(merged2).toMatchObject({ reassignedSeason: 1, flaggedSegmentCount: 0 });
    expect(await ctx.segmentsOf(ctx.year2)).toEqual([
      {
        season: 1,
        episode_start: 53,
        episode_end: 104,
        target_episode_start: 1,
        baseline: "tmdb",
        needs_review: false,
      },
    ]);

    // 年番3 runs past the 115 episodes TMDB lists so far: placed, but flagged.
    await ctx.rpc.reviewer.mergeMedia({
      sourceMediaId: ctx.year3Media,
      targetMediaId: ctx.parentId,
      reason: "牧神记 年番3 is 第105-156集 of TMDB S1",
      targetSeason: 1,
      targetEpisodeStart: 105,
    });
    expect(await ctx.segmentsOf(ctx.year3)).toEqual([
      {
        season: 1,
        episode_start: 105,
        episode_end: 156,
        target_episode_start: 1,
        baseline: "tmdb",
        needs_review: true,
      },
    ]);
  });

  test("a merge with the season only, then MoveAssociationSegments with an episode range", async () => {
    const ctx = await setup();
    await ctx.rpc.reviewer.mergeMedia({
      sourceMediaId: ctx.year2Media,
      targetMediaId: ctx.parentId,
      targetSeason: 1,
    });
    expect(await ctx.segmentsOf(ctx.year2)).toMatchObject([{ episode_start: 1, episode_end: 52 }]);

    // Still overlapping 年番1's open end: the range move refuses until 年番1 is bounded.
    const overlap = await expectRpcError(
      ctx.rpc.reviewer.moveAssociationSegments({
        associationId: ctx.year2,
        fromSeason: 1,
        toSeason: 1,
        reason: "年番2 is 第53-104集",
        episodeRange: { episodeStart: 53, episodeEnd: 104 },
      }),
    );
    expect(overlap).toMatchObject({ code: "SEGMENT_OVERLAP" });

    // Bounding 年番1 only narrows it: the overlap with 年番2 it already had does not block it.
    await ctx.rpc.reviewer.moveAssociationSegments({
      associationId: ctx.year1,
      fromSeason: 1,
      toSeason: 1,
      reason: "年番1 is 第1-52集",
      episodeRange: { episodeStart: 1, episodeEnd: 52 },
    });
    const moved = await ctx.rpc.reviewer.moveAssociationSegments({
      associationId: ctx.year2,
      fromSeason: 1,
      toSeason: 1,
      reason: "年番2 is 第53-104集",
      episodeRange: { episodeStart: 53, episodeEnd: 104, targetEpisodeStart: 1 },
    });
    expect(moved.segments).toMatchObject([
      { season: 1, episodeStart: 53, episodeEnd: 104, targetEpisodeStart: 1, needsReview: false },
    ]);
    const revision = await ctx.db
      .selectFrom("association_revisions")
      .select(["reason", "segments"])
      .where("id", "=", moved.revisionId)
      .executeTakeFirstOrThrow();
    expect(revision.reason).toBe("年番2 is 第53-104集");
  });

  test("validates the episode range and the merge's episode start", async () => {
    const ctx = await setup();
    expect(
      await expectRpcError(
        ctx.rpc.reviewer.moveAssociationSegments({
          associationId: ctx.year1,
          fromSeason: 1,
          toSeason: 1,
          reason: "bad range",
          episodeRange: { episodeStart: 60, episodeEnd: 52 },
        }),
      ),
    ).toMatchObject({ code: "INVALID_EPISODE_RANGE" });
    expect(
      await expectRpcError(
        ctx.rpc.reviewer.mergeMedia({
          sourceMediaId: ctx.year2Media,
          targetMediaId: ctx.parentId,
          targetEpisodeStart: 53,
        }),
      ),
    ).toMatchObject({ code: "TARGET_SEASON_REQUIRED" });
    expect(
      await expectRpcError(
        ctx.rpc.reviewer.mergeMedia({
          sourceMediaId: ctx.year2Media,
          targetMediaId: ctx.parentId,
          targetSeason: 1,
          targetEpisodeStart: 200,
        }),
      ),
    ).toMatchObject({ code: "INVALID_TARGET_EPISODE_START" });
    // Nothing was merged.
    const orphan = await ctx.db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", ctx.year2Media)
      .executeTakeFirstOrThrow();
    expect(orphan.merged_into_media_id).toBeNull();
  });
});
