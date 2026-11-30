import { Code } from "@connectrpc/connect";
import { proto } from "@media-ref/client";
import { createAdapterRegistry, createFakeOutboundClient } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createApiApp } from "../src/lib.ts";
import {
  createRpcClients,
  expectRpcError,
  issueApiKeyRpc,
  mediaRef,
  signUpUser,
  TEST_BASE_URL,
} from "./rpc-helpers.ts";

// #212: 《奔跑吧·大湾区篇》 (douban 38993119) merged into 《奔跑吧·特别篇》 (tmdb tv:239870) stayed on
// season 1 eps 1–8 in Douban coordinates. It belongs on season 7; season 1 is 黄河篇.
const PARENT_TMDB = "tv:239870";
const BAY_AREA_DOUBAN = "38993119";
const PARENT_SEASONS = [
  { season: 1, episodeCount: 12, airYear: 2020 },
  { season: 2, episodeCount: 12, airYear: 2021 },
  { season: 3, episodeCount: 12, airYear: 2021 },
  { season: 4, episodeCount: 10, airYear: 2022 },
  { season: 5, episodeCount: 10, airYear: 2023 },
  { season: 6, episodeCount: 10, airYear: 2024 },
  // Airing: TMDB lists more episodes than the Douban entry, so the merge can't place it.
  { season: 7, episodeCount: 10, airYear: 2025 },
];

const handles: TestDbHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

async function setup(
  options: {
    season7EpisodeCount?: number;
    season6AirYear?: number;
    bayAreaEpisodeEnd?: number | null;
  } = {},
) {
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
      authSecret: "test-secret-for-media-ref-move-segments-tests-0123456789abcdef",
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
  const user = await signUpUser(app, outbound, {
    email: "user@example.com",
    password: "StrongPassword123!",
    name: "User",
  });

  const seasons = PARENT_SEASONS.map((s) =>
    s.season === 7 && options.season7EpisodeCount !== undefined
      ? { ...s, episodeCount: options.season7EpisodeCount }
      : s.season === 6 && options.season6AirYear !== undefined
        ? { ...s, airYear: options.season6AirYear }
        : s,
  );
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "奔跑吧·特别篇",
      original_title: "奔跑吧·特别篇",
      year: 2020,
      seasons: JSON.stringify(seasons),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "tmdb",
      native_id: PARENT_TMDB,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: "奔跑吧·大湾区篇",
      original_title: "奔跑吧·大湾区篇",
      year: 2025,
      seasons: JSON.stringify([{ season: 1, episodeCount: 8, airYear: 2025 }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const bayArea = await addDouban(db, orphan.id, BAY_AREA_DOUBAN, {
    season: 1,
    episodeStart: 1,
    episodeEnd: options.bayAreaEpisodeEnd === undefined ? 8 : options.bayAreaEpisodeEnd,
    baseline: "douban",
  });

  const reviewerRpc = createRpcClients(app, { cookie: reviewer.cookie });
  const merged = await reviewerRpc.reviewer.mergeMedia({
    sourceMediaId: orphan.id,
    targetMediaId: parent.id,
    reason: "test_212 duplicate",
  });
  expect(merged.alreadyMerged).toBe(false);

  const readKey = await issueApiKeyRpc(app, user.cookie, { name: "read" });

  return {
    db,
    app,
    reviewer,
    reviewerRpc,
    userRpc: createRpcClients(app, { cookie: user.cookie }),
    readRpc: createRpcClients(app, { apiKey: readKey.key }),
    parentId: parent.id,
    bayArea,
  };
}

async function addDouban(
  db: Db,
  mediaId: string,
  nativeId: string,
  segment: {
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    baseline: "tmdb" | "douban";
  },
): Promise<string> {
  const assoc = await db
    .insertInto("associations")
    .values({ media_id: mediaId, namespace: "douban", native_id: nativeId, status: "confirmed" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const segments = [
    {
      season: segment.season,
      episodeStart: segment.episodeStart,
      episodeEnd: segment.episodeEnd,
      targetEpisodeStart: 1,
      baseline: segment.baseline,
      nonLinear: false,
      needsReview: false,
    },
  ];
  await db
    .insertInto("segments")
    .values({
      association_id: assoc.id,
      season: segment.season,
      episode_start: segment.episodeStart,
      episode_end: segment.episodeEnd,
      target_episode_start: 1,
      baseline: segment.baseline,
    })
    .execute();
  const revision = await db
    .insertInto("association_revisions")
    .values({
      association_id: assoc.id,
      revision_number: 1,
      status: "confirmed",
      segments: JSON.stringify(segments),
      reason: "seeded",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("associations")
    .set({ current_revision_id: revision.id })
    .where("id", "=", assoc.id)
    .execute();
  return assoc.id;
}

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
    .where("association_id", "=", associationId)
    .orderBy("season")
    .orderBy("episode_start")
    .execute();
}

async function revisionCount(db: Db, associationId: string): Promise<number> {
  const rows = await db
    .selectFrom("association_revisions")
    .select("id")
    .where("association_id", "=", associationId)
    .execute();
  return rows.length;
}

/** Douban native IDs the public media document places on `season`: the catalog's season view. */
async function doubanOnSeason(
  rpc: ReturnType<typeof createRpcClients>,
  season: number,
): Promise<string[]> {
  const res = await rpc.media.getMedia({ ref: mediaRef(`tmdb:${PARENT_TMDB}`) });
  return (res.document?.associations ?? [])
    .filter((a) => a.namespace === "douban" && a.segments.some((s) => s.season === season))
    .map((a) => a.nativeId)
    .sort();
}

describe("ReviewerService.MoveAssociationSegments (#212)", () => {
  test("the merge leaves the Douban entry on season 1 in Douban coordinates, flagged", async () => {
    const { db, bayArea, reviewerRpc, parentId } = await setup();

    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 1, episode_start: 1, episode_end: 8, baseline: "douban", needs_review: true },
    ]);
    const flagged = await reviewerRpc.reviewer.listNeedsReviewSegments({ mediaId: parentId });
    expect(flagged.segments.map((s) => [s.associationId, s.season, s.baseline])).toEqual([
      [bayArea, 1, "douban"],
    ]);
  });

  test("moves a needs_review Douban segment from season 1 to season 7 and records a revision", async () => {
    const { db, bayArea, reviewer, reviewerRpc, userRpc, readRpc, parentId } = await setup();
    expect(await doubanOnSeason(readRpc, 1)).toEqual([BAY_AREA_DOUBAN]);
    expect(await doubanOnSeason(readRpc, 7)).toEqual([]);

    const reason =
      "#212: 大湾区篇 is TMDB season 7; merge could not place it (airing, 8 vs 10 eps)";
    const moved = await reviewerRpc.reviewer.moveAssociationSegments({
      associationId: bayArea,
      fromSeason: 1,
      toSeason: 7,
      reason,
    });

    expect(moved).toMatchObject({
      associationId: bayArea,
      mediaId: parentId,
      revisionNumber: 2,
      baseline: "tmdb",
      movedSegmentCount: 1,
      resolvedAlertCount: 1,
    });
    expect(
      moved.previousSegments.map((s) => [s.season, s.episodeStart, s.episodeEnd, s.baseline]),
    ).toEqual([[1, 1, 8, "douban"]]);
    expect(
      moved.segments.map((s) => [
        s.season,
        s.episodeStart,
        s.episodeEnd,
        s.targetEpisodeStart,
        s.baseline,
        s.needsReview,
      ]),
    ).toEqual([[7, 1, 8, 1, "tmdb", false]]);

    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 7, episode_start: 1, episode_end: 8, baseline: "tmdb", needs_review: false },
    ]);

    // The catalog's season 7 view shows the entry; season 1 is free for 黄河篇.
    expect(await doubanOnSeason(readRpc, 7)).toEqual([BAY_AREA_DOUBAN]);
    expect(await doubanOnSeason(readRpc, 1)).toEqual([]);

    // The revision is public history: who, why, and the resulting segments.
    const history = await userRpc.association.listAssociationRevisions({
      associationId: bayArea,
    });
    const latest = history.revisions.find((r) => r.revisionNumber === 2);
    expect(latest).toBeDefined();
    expect(latest!.id).toBe(moved.revisionId);
    expect(latest!.changeRequestId).toBeUndefined();
    expect(latest!.actorUserId).toBe(reviewer.userId);
    expect(latest!.reason).toBe(reason);
    expect(latest!.status).toBe(proto.AssociationStatus.CONFIRMED);
    expect(
      latest!.segments.map((s) => [s.season, s.episodeStart, s.episodeEnd, s.baseline]),
    ).toEqual([[7, 1, 8, "tmdb"]]);
    const current = await db
      .selectFrom("associations")
      .select(["current_revision_id", "status", "media_id"])
      .where("id", "=", bayArea)
      .executeTakeFirstOrThrow();
    expect(current).toEqual({
      current_revision_id: moved.revisionId,
      status: "confirmed",
      media_id: parentId,
    });

    // Nothing is flagged any more, so the merge's segments_needs_review alert is closed.
    const flagged = await reviewerRpc.reviewer.listNeedsReviewSegments({ mediaId: parentId });
    expect(flagged.total).toBe(0);
    const alerts = await db
      .selectFrom("review_alerts")
      .select(["status", "resolved_by_user_id"])
      .where("media_id", "=", parentId)
      .where("alert_type", "=", "segments_needs_review")
      .execute();
    expect(alerts).toEqual([{ status: "resolved", resolved_by_user_id: reviewer.userId }]);

    // Moving again is a no-op and writes nothing.
    const again = await expectRpcError(
      reviewerRpc.reviewer.moveAssociationSegments({
        associationId: bayArea,
        fromSeason: 7,
        toSeason: 7,
        reason,
      }),
    );
    expect(again.code).toBe("SEGMENTS_UNCHANGED");
    expect(await revisionCount(db, bayArea)).toBe(2);
  });

  test("rejects a season the media's season structure does not have, without writing", async () => {
    const { db, bayArea, reviewerRpc } = await setup();

    for (const toSeason of [8, 0]) {
      const err = await expectRpcError(
        reviewerRpc.reviewer.moveAssociationSegments({
          associationId: bayArea,
          fromSeason: 1,
          toSeason,
          reason: "#212 wrong season",
        }),
      );
      expect(err.connectError.code).toBe(Code.InvalidArgument);
      expect(err.code).toBe("SEASON_NOT_IN_MEDIA");
    }

    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 1, episode_start: 1, episode_end: 8, baseline: "douban", needs_review: true },
    ]);
    expect(await revisionCount(db, bayArea)).toBe(1);
  });

  test("keeps the flag when the season lists fewer episodes than the segment covers", async () => {
    // Fewer TMDB episodes alone would let the merge place it (#211): a second 2025 season keeps
    // it on its own season 1, for the reviewer to move.
    const { db, bayArea, reviewerRpc, parentId } = await setup({
      season7EpisodeCount: 6,
      season6AirYear: 2025,
    });

    const moved = await reviewerRpc.reviewer.moveAssociationSegments({
      associationId: bayArea,
      fromSeason: 1,
      toSeason: 7,
      reason: "#212 season 7, still airing on TMDB",
    });
    expect(moved.resolvedAlertCount).toBe(0);
    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 7, episode_start: 1, episode_end: 8, baseline: "tmdb", needs_review: true },
    ]);
    const alerts = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("media_id", "=", parentId)
      .where("alert_type", "=", "segments_needs_review")
      .execute();
    expect(alerts).toEqual([{ status: "open" }]);
  });

  test("keeps an open-ended segment flagged: its end is not verified by the season's count", async () => {
    const { db, bayArea, reviewerRpc, readRpc, parentId } = await setup({
      bayAreaEpisodeEnd: null,
    });
    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 1, episode_start: 1, episode_end: null, baseline: "douban", needs_review: true },
    ]);

    const moved = await reviewerRpc.reviewer.moveAssociationSegments({
      associationId: bayArea,
      fromSeason: 1,
      toSeason: 7,
      reason: "#212 whole-season entry belongs on season 7",
    });
    expect(moved.resolvedAlertCount).toBe(0);
    expect(
      moved.segments.map((s) => [s.season, s.episodeStart, s.episodeEnd, s.needsReview]),
    ).toEqual([[7, 1, undefined, true]]);
    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 7, episode_start: 1, episode_end: null, baseline: "tmdb", needs_review: true },
    ]);
    expect(await doubanOnSeason(readRpc, 7)).toEqual([BAY_AREA_DOUBAN]);

    const flagged = await reviewerRpc.reviewer.listNeedsReviewSegments({ mediaId: parentId });
    expect(flagged.total).toBe(1);
    const alerts = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("media_id", "=", parentId)
      .where("alert_type", "=", "segments_needs_review")
      .execute();
    expect(alerts).toEqual([{ status: "open" }]);
  });

  test("rejects a move onto episodes another Douban entry already holds", async () => {
    const { db, bayArea, reviewerRpc, parentId } = await setup();
    const holder = await addDouban(db, parentId, "99999999", {
      season: 7,
      episodeStart: 5,
      episodeEnd: 10,
      baseline: "tmdb",
    });

    const err = await expectRpcError(
      reviewerRpc.reviewer.moveAssociationSegments({
        associationId: bayArea,
        fromSeason: 1,
        toSeason: 7,
        reason: "#212 overlap",
      }),
    );
    expect(err.connectError.code).toBe(Code.Aborted);
    expect(err.code).toBe("SEGMENT_OVERLAP");
    expect((await segmentsOf(db, bayArea))[0]).toMatchObject({ season: 1, baseline: "douban" });
    expect(await revisionCount(db, bayArea)).toBe(1);
    expect(await revisionCount(db, holder)).toBe(1);
  });

  test("moves one of several entries a merge left overlapping on season 1, one at a time", async () => {
    const { db, bayArea, reviewerRpc, parentId } = await setup();
    // 黄河篇 rightly on season 1, plus another merged per-season entry stuck there too: three
    // Douban entries now overlap on season 1, as mergeMedia allows.
    const yellowRiver = await addDouban(db, parentId, "35000001", {
      season: 1,
      episodeStart: 1,
      episodeEnd: 12,
      baseline: "tmdb",
    });
    const sixth = await addDouban(db, parentId, "36000006", {
      season: 1,
      episodeStart: 1,
      episodeEnd: 10,
      baseline: "douban",
    });

    // The others still overlapping each other on season 1 doesn't block moving one to a free season.
    const movedSixth = await reviewerRpc.reviewer.moveAssociationSegments({
      associationId: sixth,
      fromSeason: 1,
      toSeason: 6,
      reason: "#212 season 6 entry merged onto season 1",
    });
    expect(movedSixth.segments.map((s) => [s.season, s.episodeStart, s.episodeEnd])).toEqual([
      [6, 1, 10],
    ]);

    // Moving onto episodes that entry now holds is still refused, without writing.
    const err = await expectRpcError(
      reviewerRpc.reviewer.moveAssociationSegments({
        associationId: bayArea,
        fromSeason: 1,
        toSeason: 6,
        reason: "#212 wrong target",
      }),
    );
    expect(err.connectError.code).toBe(Code.Aborted);
    expect(err.code).toBe("SEGMENT_OVERLAP");
    expect((await segmentsOf(db, bayArea))[0]).toMatchObject({ season: 1, baseline: "douban" });
    expect(await revisionCount(db, bayArea)).toBe(1);

    await reviewerRpc.reviewer.moveAssociationSegments({
      associationId: bayArea,
      fromSeason: 1,
      toSeason: 7,
      reason: "#212 大湾区篇 is season 7",
    });
    expect(await segmentsOf(db, bayArea)).toEqual([
      { season: 7, episode_start: 1, episode_end: 8, baseline: "tmdb", needs_review: false },
    ]);
    expect(await segmentsOf(db, yellowRiver)).toEqual([
      { season: 1, episode_start: 1, episode_end: 12, baseline: "tmdb", needs_review: false },
    ]);
  });

  test("validates the request and needs a reviewer", async () => {
    const { db, bayArea, reviewerRpc, userRpc } = await setup();

    const forbidden = await expectRpcError(
      userRpc.reviewer.moveAssociationSegments({
        associationId: bayArea,
        fromSeason: 1,
        toSeason: 7,
        reason: "#212",
      }),
    );
    expect(forbidden.connectError.code).toBe(Code.PermissionDenied);

    const cases: Array<
      [Parameters<typeof reviewerRpc.reviewer.moveAssociationSegments>[0], string]
    > = [
      [{ associationId: bayArea, fromSeason: 1, toSeason: 7, reason: "  " }, "REASON_REQUIRED"],
      [
        { associationId: "nope", fromSeason: 1, toSeason: 7, reason: "#212" },
        "INVALID_ASSOCIATION_ID",
      ],
      [
        { associationId: crypto.randomUUID(), fromSeason: 1, toSeason: 7, reason: "#212" },
        "ASSOCIATION_NOT_FOUND",
      ],
      [
        { associationId: bayArea, fromSeason: 3, toSeason: 7, reason: "#212" },
        "NO_SEGMENTS_ON_SEASON",
      ],
      [{ associationId: bayArea, fromSeason: -1, toSeason: 7, reason: "#212" }, "INVALID_SEASON"],
    ];
    for (const [request, code] of cases) {
      const err = await expectRpcError(reviewerRpc.reviewer.moveAssociationSegments(request));
      expect(err.code).toBe(code);
    }
    expect(await revisionCount(db, bayArea)).toBe(1);
  });

  test("leaves change request decisions with the review agent", async () => {
    const { reviewerRpc } = await setup();
    const err = await expectRpcError(
      reviewerRpc.reviewer.approveChangeRequest({ id: crypto.randomUUID() }),
    );
    expect(err.code).toBe("DECIDED_BY_REVIEW_AGENT");
  });
});
