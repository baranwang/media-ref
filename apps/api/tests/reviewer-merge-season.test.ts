import { createAdapterRegistry, createFakeOutboundClient } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, expect, test } from "vite-plus/test";
import { createApiApp } from "../src/lib.ts";
import { createRpcClients, expectRpcError, signUpUser, TEST_BASE_URL } from "./rpc-helpers.ts";

const handles: TestDbHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

// #211: 特别篇 has two regular seasons in 2026, so only the reviewer can say which one
// 《奔跑吧·大湾区篇》 is.
async function seedSpecialAndOrphan(db: Db) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "奔跑吧·特别篇",
      original_title: "奔跑吧·特别篇",
      year: 2020,
      seasons: JSON.stringify([
        { season: 1, episodeCount: 6, airYear: 2020 },
        { season: 6, episodeCount: 4, airYear: 2026 },
        { season: 7, episodeCount: 3, airYear: 2026 },
      ]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: "奔跑吧·大湾区篇",
      original_title: "奔跑吧·大湾区篇",
      year: 2026,
      seasons: JSON.stringify([{ season: 1, episodeCount: 8, airYear: 2026 }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const douban = await db
    .insertInto("associations")
    .values({
      media_id: orphan.id,
      namespace: "douban",
      native_id: "38993119",
      status: "confirmed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: douban.id,
      season: 1,
      episode_start: 1,
      episode_end: 8,
      target_episode_start: 1,
      baseline: "douban",
    })
    .execute();
  return { parentId: parent.id, orphanId: orphan.id, doubanId: douban.id };
}

test("MergeMedia takes the reviewer's target season for a Douban entry (#211)", async () => {
  const testDb = await createTestDb();
  handles.push(testDb);
  const outbound = createFakeOutboundClient({
    fetchExternal: (request) => {
      throw new Error(`Unexpected outbound request: ${request.url}`);
    },
  });
  const app = createApiApp({
    dbRead: testDb.readDb,
    dbWrite: testDb.writeDb,
    outbound,
    adapterRegistry: createAdapterRegistry(),
    config: {
      baseUrl: TEST_BASE_URL,
      authSecret: "test-secret-for-media-ref-reviewer-merge-season-0123456789abcdef",
    },
  });
  const owner = await signUpUser(app, outbound, {
    email: "owner@example.com",
    password: "StrongPassword123!",
    name: "Owner",
  });
  await testDb.writeDb
    .updateTable("user")
    .set({ role: "owner" })
    .where("id", "=", owner.userId)
    .execute();
  const { parentId, orphanId, doubanId } = await seedSpecialAndOrphan(testDb.writeDb);
  const rpc = createRpcClients(app, { cookie: owner.cookie });

  const missing = await expectRpcError(
    rpc.reviewer.mergeMedia({ sourceMediaId: orphanId, targetMediaId: parentId, targetSeason: 8 }),
  );
  expect(missing).toMatchObject({ status: 400, code: "INVALID_TARGET_SEASON" });

  const merged = await rpc.reviewer.mergeMedia({
    sourceMediaId: orphanId,
    targetMediaId: parentId,
    reason: "《奔跑吧·大湾区篇》 is 特别篇 season 7",
    targetSeason: 7,
  });
  expect(merged).toMatchObject({
    sourceMediaId: orphanId,
    targetMediaId: parentId,
    movedAssociationCount: 1,
    flaggedSegmentCount: 0,
    reassignedSeason: 7,
    migratedChangeRequestCount: 0,
    alreadyMerged: false,
  });
  const segments = await testDb.writeDb
    .selectFrom("segments")
    .select(["season", "baseline", "needs_review"])
    .where("association_id", "=", doubanId)
    .execute();
  expect(segments).toEqual([{ season: 7, baseline: "tmdb", needs_review: false }]);
});
