import {
  areMediaSnapshotsCompatibleForAutoMerge,
  catalogEntrySeasonInTarget,
  claimDueJobs,
  completeJobWithFencing,
  convergeDuplicateMedia,
  enqueueJob,
  enqueuePendingEvidenceChecks,
  ensureReviewAgentUser,
  EVIDENCE_CHECK_JOB_TYPE,
  isSplitEpisodeCount,
  mergeMedia,
  MediaSyncError,
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  placeTargetCatalogEntryOnTmdb,
  rebaseCatalogEntrySegments,
  titleSeasonNumber,
  titlesWithoutPlacedSeasonNumber,
  verifyAndAutoMergeDuplicateMedia,
  type TmdbGateway,
  type TmdbSeasonStructure,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { sql } from "kysely";
import { afterEach, describe, expect, test } from "vite-plus/test";

// Samples verified in #201: a Douban per-season / 年番 entry built as its own media.
type Season = { season: number; episodeCount: number; airYear: number };
interface Sample {
  name: string;
  parent: { title: string; year: number; tmdb: string; seasons: Season[] };
  /** The parent's own Douban entries, in TMDB's baseline unless `baseline` says otherwise. */
  parentDouban: Array<{
    id: string;
    season: number;
    episodeEnd: number | null;
    baseline?: "tmdb" | "douban";
  }>;
  orphan: { title: string; year: number; douban: string; episodes: number };
}

const GOT: Sample = {
  name: "权力的游戏 第三季",
  parent: {
    title: "权力的游戏",
    year: 2011,
    tmdb: "tv:1399",
    seasons: [
      { season: 0, episodeCount: 300, airYear: 2010 },
      ...[2011, 2012, 2013, 2014, 2015, 2016].map((airYear, i) => ({
        season: i + 1,
        episodeCount: 10,
        airYear,
      })),
      { season: 7, episodeCount: 7, airYear: 2017 },
      { season: 8, episodeCount: 6, airYear: 2019 },
    ],
  },
  parentDouban: [
    { id: "3016187", season: 1, episodeEnd: null },
    { id: "6558062", season: 2, episodeEnd: null },
  ],
  orphan: { title: "权力的游戏 第三季", year: 2013, douban: "10590706", episodes: 10 },
};
const SQUID: Sample = {
  name: "鱿鱼游戏 第一季",
  parent: {
    title: "鱿鱼游戏",
    year: 2021,
    tmdb: "tv:93405",
    seasons: [
      { season: 1, episodeCount: 9, airYear: 2021 },
      { season: 2, episodeCount: 7, airYear: 2024 },
      { season: 3, episodeCount: 6, airYear: 2025 },
    ],
  },
  parentDouban: [{ id: "35656342", season: 2, episodeEnd: 7 }],
  orphan: { title: "鱿鱼游戏 第一季", year: 2021, douban: "34812928", episodes: 9 },
};
const STRANGER: Sample = {
  name: "怪奇物语 第二季",
  parent: {
    title: "怪奇物语",
    year: 2016,
    tmdb: "tv:66732",
    seasons: [
      { season: 1, episodeCount: 8, airYear: 2016 },
      { season: 2, episodeCount: 9, airYear: 2017 },
      { season: 3, episodeCount: 8, airYear: 2019 },
      { season: 4, episodeCount: 9, airYear: 2022 },
      { season: 5, episodeCount: 8, airYear: 2025 },
    ],
  },
  parentDouban: [{ id: "35774681", season: 1, episodeEnd: 8 }],
  orphan: { title: "怪奇物语 第二季", year: 2017, douban: "26844438", episodes: 9 },
};
const XIANNI: Sample = {
  name: "仙逆 年番2",
  parent: {
    title: "仙逆",
    year: 2023,
    tmdb: "tv:223911",
    seasons: [
      { season: 0, episodeCount: 2, airYear: 2025 },
      { season: 1, episodeCount: 200, airYear: 2023 },
    ],
  },
  parentDouban: [{ id: "35679839", season: 1, episodeEnd: null }],
  orphan: { title: "仙逆 年番2", year: 2025, douban: "37220616", episodes: 52 },
};
const MUSHEN: Sample = {
  name: "牧神记 年番2",
  parent: {
    title: "牧神记",
    year: 2024,
    tmdb: "tv:236534",
    seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
  },
  parentDouban: [{ id: "36576581", season: 1, episodeEnd: null }],
  orphan: { title: "牧神记 年番2", year: 2025, douban: "37449251", episodes: 52 },
};

// #211: 《奔跑吧·大湾区篇》 is 特别篇 (tmdb:tv:239870) season 7, still airing when merged: Douban
// lists 8 episodes, TMDB had 3. Earlier seasons here are a stand-in season structure.
const RUNNING_MAN_SPECIAL: Sample = {
  name: "奔跑吧·大湾区篇",
  parent: {
    title: "奔跑吧·特别篇",
    year: 2020,
    tmdb: "tv:239870",
    seasons: [
      { season: 0, episodeCount: 2, airYear: 2026 },
      { season: 1, episodeCount: 6, airYear: 2020 },
      { season: 2, episodeCount: 4, airYear: 2021 },
      { season: 3, episodeCount: 5, airYear: 2022 },
      { season: 4, episodeCount: 4, airYear: 2023 },
      { season: 5, episodeCount: 6, airYear: 2024 },
      { season: 6, episodeCount: 4, airYear: 2025 },
      { season: 7, episodeCount: 3, airYear: 2026 },
    ],
  },
  parentDouban: [],
  orphan: { title: "奔跑吧·大湾区篇", year: 2026, douban: "38993119", episodes: 8 },
};
// The same, but with a second regular season airing the same year: nothing tells them apart.
const RUNNING_MAN_TWO_IN_A_YEAR: Sample = {
  ...RUNNING_MAN_SPECIAL,
  name: "奔跑吧·大湾区篇 (two 2026 seasons)",
  parent: {
    ...RUNNING_MAN_SPECIAL.parent,
    seasons: RUNNING_MAN_SPECIAL.parent.seasons.map((s) =>
      s.season === 6 ? { ...s, airYear: 2026 } : s,
    ),
  },
};

const orphanSeasons = (s: Sample) => [
  { season: 1, episodeCount: s.orphan.episodes, airYear: s.orphan.year },
];

async function seed(db: Db, s: Sample) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: s.parent.title,
      original_title: s.parent.title,
      year: s.parent.year,
      seasons: JSON.stringify(s.parent.seasons),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: s.orphan.title,
      original_title: s.orphan.title,
      year: s.orphan.year,
      seasons: JSON.stringify(orphanSeasons(s)),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "tmdb",
      native_id: s.parent.tmdb,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
  const addDouban = async (
    mediaId: string,
    nativeId: string,
    segment: { season: number; episodeEnd: number | null; baseline: "tmdb" | "douban" },
  ) => {
    const row = await db
      .insertInto("associations")
      .values({ media_id: mediaId, namespace: "douban", native_id: nativeId, status: "confirmed" })
      .returning("id")
      .executeTakeFirstOrThrow();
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
    return row.id;
  };
  for (const d of s.parentDouban)
    await addDouban(parent.id, d.id, { ...d, baseline: d.baseline ?? "tmdb" });
  const orphanDouban = await addDouban(orphan.id, s.orphan.douban, {
    season: 1,
    // An entry whose count Douban doesn't know yet (0 集) runs open-ended.
    episodeEnd: s.orphan.episodes > 0 ? s.orphan.episodes : null,
    baseline: "douban",
  });
  return { parentId: parent.id, orphanId: orphan.id, orphanDouban };
}

describe("Douban per-season entries built as their own media (#201)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  test("the entry's season is the parent's only regular season with the same air year and episode count", () => {
    const place = (s: Sample) =>
      catalogEntrySeasonInTarget(
        { baseline: "douban", seasons: orphanSeasons(s) },
        { baseline: "tmdb", seasons: s.parent.seasons },
      );
    expect(place(GOT)).toBe(3);
    expect(place(SQUID)).toBe(1);
    expect(place(STRANGER)).toBe(2);
    // A 年番 is an episode range of one TMDB season; air year and count alone can't place it,
    // and season 0 specials (剧场版《神临之战》《弑仙之战》) never qualify.
    expect(place(XIANNI)).toBeNull();
    expect(place(MUSHEN)).toBeNull();
    // Only an entry's own baseline is in Douban/Bangumi season-1 coordinates.
    expect(
      catalogEntrySeasonInTarget(
        { baseline: "tmdb", seasons: orphanSeasons(GOT) },
        { baseline: "tmdb", seasons: GOT.parent.seasons },
      ),
    ).toBeNull();
  });

  test("「年番 N」 normalizes like 「第 N 季」, while a same-title show from another year stays apart", () => {
    const tv = (title: string, year: number) => ({
      type: "tv" as const,
      title,
      originalTitle: null,
      year,
      seasons: [],
    });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("仙逆 年番2", 2023), tv("仙逆", 2023)),
    ).toEqual({ compatible: true });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("牧神记 年番 2", 2024), tv("牧神记", 2024)),
    ).toEqual({ compatible: true });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("疾风劲草", 1987), tv("疾风劲草", 2027)),
    ).toEqual({ compatible: false, reason: "year_mismatch" });
  });

  test.each([
    [GOT.name, GOT, 3],
    [SQUID.name, SQUID, 1],
    [STRANGER.name, STRANGER, 2],
  ] as const)(
    "%s merges into its TMDB parent with the entry on season %i",
    async (_, sample, season) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const { parentId, orphanId, orphanDouban } = await seed(db, sample);

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_201",
      });
      expect(result).toMatchObject({
        merged: true,
        sourceMediaId: orphanId,
        targetMediaId: parentId,
      });

      const assoc = await db
        .selectFrom("associations")
        .select("media_id")
        .where("id", "=", orphanDouban)
        .executeTakeFirstOrThrow();
      expect(assoc.media_id).toBe(parentId);
      const segments = await db
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "target_episode_start", "baseline"])
        .select("needs_review")
        .where("association_id", "=", orphanDouban)
        .execute();
      expect(segments).toEqual([
        {
          season,
          episode_start: 1,
          episode_end: sample.orphan.episodes,
          target_episode_start: 1,
          baseline: "tmdb",
          needs_review: false,
        },
      ]);
    },
  );

  test.each([
    [XIANNI.name, XIANNI],
    [MUSHEN.name, MUSHEN],
  ] as const)(
    "%s is not placed on the parent's season 1 start or on season 0",
    async (_, sample) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const { parentId, orphanId, orphanDouban } = await seed(db, sample);

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_201",
      });
      expect(result).toMatchObject({
        merged: false,
        blockReason: "conflicting_catalog_association:douban",
      });
      const segments = await db
        .selectFrom("segments")
        .select(["season", "baseline"])
        .where("association_id", "=", orphanDouban)
        .execute();
      expect(segments).toEqual([{ season: 1, baseline: "douban" }]);
    },
  );

  // #306: older Douban-seeded data left 「怪奇物语 第五季」 (35774681) on TMDB-baseline 怪奇物语 as
  // its own S1 E1–8 / douban. That is no TMDB season: the season-1 entry still lands on TMDB S1.
  const STRANGER_FIRST: Sample = {
    ...STRANGER,
    name: "怪奇物语 第一季",
    parentDouban: [{ id: "35774681", season: 1, episodeEnd: 8, baseline: "douban" }],
    orphan: { title: "怪奇物语 第一季", year: 2016, douban: "26359270", episodes: 8 },
  };

  test("a season-1 entry merges beside the parent's entry left in another baseline (#306)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const { parentId, orphanId } = await seed(db, STRANGER_FIRST);

    const result = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_306",
    });
    expect(result).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    const douban = await db
      .selectFrom("associations")
      .innerJoin("segments", "segments.association_id", "associations.id")
      .select(["associations.native_id", "segments.season", "segments.baseline"])
      .where("associations.media_id", "=", parentId)
      .where("associations.namespace", "=", "douban")
      .orderBy("associations.native_id")
      .execute();
    expect(douban).toEqual([
      { native_id: "26359270", season: 1, baseline: "tmdb" },
      { native_id: "35774681", season: 1, baseline: "douban" },
    ]);
  });

  test.each([
    // Two entries on the same TMDB positions are two claims to one season.
    [
      "the parent's own entry in its baseline",
      { ...STRANGER_FIRST, parentDouban: [{ id: "35774681", season: 1, episodeEnd: 8 }] },
    ],
    // An entry no season placement moves stays in its own baseline: it is still compared with the
    // parent's entries in that baseline, as before.
    [
      "the parent's entry in the unplaced entry's baseline",
      {
        ...XIANNI,
        parentDouban: [
          { id: "35679839", season: 1, episodeEnd: null, baseline: "douban" as const },
        ],
      },
    ],
  ] as const)(
    "a Douban entry on the same positions as %s still blocks the merge (#306)",
    async (_, sample) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const { parentId, orphanId } = await seed(db, {
        ...sample,
        parentDouban: [...sample.parentDouban],
      });

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_306",
      });
      expect(result).toMatchObject({
        merged: false,
        blockReason: "conflicting_catalog_association:douban",
      });
    },
  );
});

async function mergedSegments(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
    .where("association_id", "=", associationId)
    .execute();
}

async function insertChangeRequest(
  db: Db,
  input: {
    mediaId: string;
    submitterUserId: string;
    status: "pending_evidence" | "needs_review" | "approved" | "rejected";
    namespace: "youku" | "tencent";
    nativeId: string;
    targetExternalKey: string;
    segments: Array<{
      season: number;
      episodeStart: number;
      episodeEnd: number | null;
      targetEpisodeStart: number;
      baseline: "douban" | "tmdb";
    }>;
    conflictReason?: string;
    evidence?: Record<string, unknown>;
    createdAt?: Date;
  },
) {
  const row = await db
    .insertInto("change_requests")
    .values({
      status: input.status,
      submitter_user_id: input.submitterUserId,
      media_id: input.mediaId,
      target_external_key: input.targetExternalKey,
      namespace: input.namespace,
      raw_native_id: input.nativeId,
      native_id: input.nativeId,
      segments: JSON.stringify(
        input.segments.map((s) => ({ ...s, nonLinear: false, needsReview: false })),
      ),
      evidence: JSON.stringify(input.evidence ?? { gate: { conflicts: [] } }),
      conflict_reason: input.conflictReason ?? null,
      ...(input.createdAt ? { created_at: input.createdAt } : {}),
      updated_at: new Date("2026-11-29T00:00:00Z"),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function activeEvidenceChecks(db: Db, changeRequestId: string) {
  return db
    .selectFrom("background_jobs")
    .select(["payload", "status"])
    .where("job_type", "=", EVIDENCE_CHECK_JOB_TYPE)
    .where("dedupe_key", "=", `${EVIDENCE_CHECK_JOB_TYPE}:${changeRequestId}`)
    .where("status", "in", ["pending", "leased"])
    .execute();
}

// What a Douban evidence check cached on a request: the entry's own season 1, no TMDB id.
const DOUBAN_CATALOG = {
  namespace: "douban",
  canonicalId: "38993119",
  mediaType: "tv",
  seasons: [{ season: 1, episodeCount: 8 }],
};

async function readChangeRequest(db: Db, id: string) {
  return db
    .selectFrom("change_requests")
    .select(["media_id", "status", "segments", "evidence", "conflict_reason", "updated_at"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

describe("Merging a Douban entry for a season still airing (#211, #213)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(sample: Sample) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    return { db, ...(await seed(db, sample)) };
  }

  test("an airing season with fewer TMDB episodes than Douban is the only same-year regular season", () => {
    const place = (s: Sample) =>
      placeCatalogEntrySeason(
        { baseline: "douban", seasons: orphanSeasons(s) },
        { baseline: "tmdb", seasons: s.parent.seasons },
      );
    expect(place(RUNNING_MAN_SPECIAL)).toEqual({ season: 7, rule: "airing_same_year" });
    // Two regular seasons in 2026 and neither has 8 episodes: no guess. Season 0 (2026) never counts.
    expect(place(RUNNING_MAN_TWO_IN_A_YEAR)).toBeNull();
    // Completed seasons keep matching on year and count (#201).
    expect(place(GOT)).toEqual({ season: 3, rule: "same_year_and_count" });
    // TMDB listing more episodes than the entry is not an airing season of it.
    expect(
      placeCatalogEntrySeason(
        { baseline: "douban", seasons: [{ season: 1, episodeCount: 2, airYear: 2026 }] },
        { baseline: "tmdb", seasons: RUNNING_MAN_SPECIAL.parent.seasons },
      ),
    ).toBeNull();
    // An exact count still picks one of two same-year seasons.
    expect(
      placeCatalogEntrySeason(
        { baseline: "douban", seasons: [{ season: 1, episodeCount: 4, airYear: 2026 }] },
        { baseline: "tmdb", seasons: RUNNING_MAN_TWO_IN_A_YEAR.parent.seasons },
      ),
    ).toEqual({ season: 6, rule: "same_year_and_count" });
    expect(
      catalogEntrySeasonInTarget(
        { baseline: "bangumi", seasons: orphanSeasons(RUNNING_MAN_SPECIAL) },
        { baseline: "tmdb", seasons: RUNNING_MAN_SPECIAL.parent.seasons },
      ),
    ).toBe(7);
  });

  test.each([
    [RUNNING_MAN_SPECIAL.name, 7, RUNNING_MAN_SPECIAL],
    [GOT.name, 3, GOT],
  ] as const)(
    "MergeMedia puts %s on season %i without a target season",
    async (_, season, sample) => {
      const { db, parentId, orphanId, orphanDouban } = await setup(sample);
      const result = await mergeMedia(db, {
        sourceMediaId: orphanId,
        targetMediaId: parentId,
        actorUserId: null,
        reason: "test_211",
      });
      expect(result).toMatchObject({
        movedAssociationCount: 1,
        flaggedSegmentCount: 0,
        reassignedSeason: season,
        alreadyMerged: false,
      });
      expect(await mergedSegments(db, orphanDouban)).toEqual([
        {
          season,
          episode_start: 1,
          episode_end: sample.orphan.episodes,
          baseline: "tmdb",
          needs_review: false,
        },
      ]);
    },
  );

  test("two same-year seasons leave the entry flagged on its own season 1 unless the reviewer names one", async () => {
    const guessed = await setup(RUNNING_MAN_TWO_IN_A_YEAR);
    const result = await mergeMedia(guessed.db, {
      sourceMediaId: guessed.orphanId,
      targetMediaId: guessed.parentId,
      actorUserId: null,
    });
    expect(result).toMatchObject({ reassignedSeason: null, flaggedSegmentCount: 1 });
    expect(await mergedSegments(guessed.db, guessed.orphanDouban)).toEqual([
      { season: 1, episode_start: 1, episode_end: 8, baseline: "douban", needs_review: true },
    ]);

    const named = await setup(RUNNING_MAN_TWO_IN_A_YEAR);
    const forced = await mergeMedia(named.db, {
      sourceMediaId: named.orphanId,
      targetMediaId: named.parentId,
      actorUserId: null,
      targetSeason: 7,
    });
    expect(forced).toMatchObject({ reassignedSeason: 7, flaggedSegmentCount: 0 });
    expect(await mergedSegments(named.db, named.orphanDouban)).toEqual([
      { season: 7, episode_start: 1, episode_end: 8, baseline: "tmdb", needs_review: false },
    ]);
  });

  test("a target season overrides the automatic placement", async () => {
    const { db, parentId, orphanId, orphanDouban } = await setup(RUNNING_MAN_SPECIAL);
    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      targetSeason: 6,
    });
    expect(result.reassignedSeason).toBe(6);
    expect(await mergedSegments(db, orphanDouban)).toMatchObject([{ season: 6, baseline: "tmdb" }]);
  });

  test("a target season the target doesn't have, or a source that isn't one catalog entry, merges nothing", async () => {
    const { db, parentId, orphanId, orphanDouban } = await setup(RUNNING_MAN_SPECIAL);
    const missing = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      targetSeason: 9,
    }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(MediaSyncError);
    expect(missing).toMatchObject({ code: "INVALID_TARGET_SEASON", status: 400 });
    const negative = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      targetSeason: -1,
    }).catch((error: unknown) => error);
    expect(negative).toMatchObject({ code: "INVALID_TARGET_SEASON", status: 400 });

    const orphan = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", orphanId)
      .executeTakeFirstOrThrow();
    expect(orphan.merged_into_media_id).toBeNull();
    expect(await mergedSegments(db, orphanDouban)).toMatchObject([
      { season: 1, baseline: "douban" },
    ]);

    // Merging the TMDB-baseline parent into the orphan: the source isn't one catalog entry.
    const reversed = await mergeMedia(db, {
      sourceMediaId: parentId,
      targetMediaId: orphanId,
      actorUserId: null,
      targetSeason: 1,
    }).catch((error: unknown) => error);
    expect(reversed).toMatchObject({ code: "TARGET_SEASON_NOT_APPLICABLE", status: 409 });
  });

  test("unresolved change requests moved from the source follow the entry onto its season (#213)", async () => {
    const { db, parentId, orphanId } = await setup(RUNNING_MAN_SPECIAL);
    const submitter = await ensureReviewAgentUser(db);
    // 优酷 324faeb8: two segments on the Douban entry's season 1, targetEpisodeStart 4 and 9.
    const youkuSegments = [
      { season: 1, episodeStart: 1, episodeEnd: 4, targetEpisodeStart: 4, baseline: "douban" },
      { season: 1, episodeStart: 5, episodeEnd: 8, targetEpisodeStart: 9, baseline: "douban" },
    ] as const;
    const youku = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "youku",
      nativeId: "cdbf205f0dfd463da835",
      targetExternalKey: "douban:38993119",
      segments: [...youkuSegments],
      conflictReason: "target_episode_start_mismatch",
      evidence: { gate: { conflicts: [] }, catalog: DOUBAN_CATALOG },
      // Older than the evidence deadline: the requeued check gets a deadline of its own.
      createdAt: new Date("2026-11-01T00:00:00Z"),
    });
    const pending = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "pending_evidence",
      namespace: "tencent",
      nativeId: "mzc00200orphan",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    const decided = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "rejected",
      namespace: "youku",
      nativeId: "decidedyouku",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    // Already the parent's: its season 1 is 黄河篇 and stays that way.
    const parentOwn = await insertChangeRequest(db, {
      mediaId: parentId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "tencent",
      nativeId: "mzc00200parent",
      targetExternalKey: "tmdb:tv:239870",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    const parentBefore = await readChangeRequest(db, parentOwn);

    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      now: new Date("2026-11-30T11:42:00Z"),
    });
    expect(result).toMatchObject({ reassignedSeason: 7, migratedChangeRequestCount: 2 });

    const youkuAfter = await readChangeRequest(db, youku);
    expect(youkuAfter.media_id).toBe(parentId);
    expect(youkuAfter.segments).toEqual([
      {
        season: 7,
        episodeStart: 1,
        episodeEnd: 4,
        targetEpisodeStart: 4,
        baseline: "tmdb",
        nonLinear: false,
        needsReview: false,
      },
      {
        season: 7,
        episodeStart: 5,
        episodeEnd: 8,
        targetEpisodeStart: 9,
        baseline: "tmdb",
        nonLinear: false,
        needsReview: false,
      },
    ]);
    // Its cached catalog was the Douban entry's: it is checked again against the target's.
    expect(youkuAfter.status).toBe("pending_evidence");
    expect(youkuAfter.conflict_reason).toBeNull();
    expect(youkuAfter.evidence).not.toHaveProperty("catalog");
    expect(await activeEvidenceChecks(db, youku)).toEqual([
      { payload: { changeRequestId: youku }, status: "pending" },
    ]);
    expect(youkuAfter.evidence).toMatchObject({
      gate: { conflicts: [] },
      evidenceRequeuedAt: "2026-11-30T11:42:00.000Z",
      mediaMerge: {
        evidenceRechecked: true,
        previousStatus: "needs_review",
        sourceMediaId: orphanId,
        targetMediaId: parentId,
        mergedAt: "2026-11-30T11:42:00.000Z",
        sourceBaseline: "douban",
        targetBaseline: "tmdb",
        seasonReassigned: true,
        season: 7,
        rule: "airing_same_year",
        previousSegments: youkuSegments.map((s) => ({
          ...s,
          nonLinear: false,
          needsReview: false,
        })),
      },
    });
    const pendingAfter = await readChangeRequest(db, pending);
    expect(pendingAfter.segments).toMatchObject([
      { season: 7, baseline: "tmdb", episodeEnd: null },
    ]);
    // A check runs on it as it is now, reading the target's catalog.
    expect(pendingAfter.status).toBe("pending_evidence");
    expect(await activeEvidenceChecks(db, pending)).toEqual([
      { payload: { changeRequestId: pending }, status: "pending" },
    ]);

    // A decided request keeps the coordinates it was decided on.
    const decidedAfter = await readChangeRequest(db, decided);
    expect(decidedAfter.media_id).toBe(parentId);
    expect(decidedAfter.segments).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(decidedAfter.evidence).not.toHaveProperty("mediaMerge");

    expect(await readChangeRequest(db, parentOwn)).toEqual(parentBefore);

    // The sweep leaves the requeued check alone although the request is weeks old.
    await enqueuePendingEvidenceChecks(db, { now: new Date("2026-11-30T12:00:00Z") });
    expect((await readChangeRequest(db, youku)).status).toBe("pending_evidence");
  });

  test("the merge takes an evidence check's job row before its request row, the order the check commits in", async () => {
    const { db, parentId, orphanId } = await setup(RUNNING_MAN_SPECIAL);
    const submitter = await ensureReviewAgentUser(db);
    // Both media have a 腾讯 原声 variant: the merge folds the source's into the target's and
    // remaps the requests on it.
    const [sourceVariant] = await db
      .insertInto("variants")
      .values([
        { media_id: orphanId, platform: "tencent", description: "原声" },
        { media_id: parentId, platform: "tencent", description: "原声" },
      ])
      .returning(["id", "media_id"])
      .execute()
      .then((rows) => rows.filter((r) => r.media_id === orphanId));
    const tencent = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "pending_evidence",
      namespace: "tencent",
      nativeId: "mzc00200order",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await db
      .updateTable("change_requests")
      .set({ variant_id: sourceVariant!.id })
      .where("id", "=", tencent)
      .execute();
    await enqueueJob(db, {
      jobType: EVIDENCE_CHECK_JOB_TYPE,
      payload: { changeRequestId: tencent },
      dedupeKey: `${EVIDENCE_CHECK_JOB_TYPE}:${tencent}`,
      runAfter: new Date("2026-11-30T11:00:00Z"),
    });
    const [job] = await claimDueJobs(db, {
      now: new Date("2026-11-30T11:40:00Z"),
      batchSize: 1,
      leaseDurationMs: 5 * 60_000,
      jobTypes: [EVIDENCE_CHECK_JOB_TYPE],
    });

    // The check commits: it holds its job row and is about to take the request row.
    const running: { merge?: Promise<unknown> } = {};
    await db.transaction().execute(async (check) => {
      await check
        .selectFrom("background_jobs")
        .select("id")
        .where("id", "=", job!.id)
        .forUpdate()
        .execute();
      running.merge = mergeMedia(db, {
        sourceMediaId: orphanId,
        targetMediaId: parentId,
        actorUserId: null,
        now: new Date("2026-11-30T11:42:00Z"),
      });
      // Wait until the merge blocks on a lock: the job row.
      for (let i = 0; ; i += 1) {
        // pg_stat_activity is read once per transaction unless its snapshot is cleared.
        await sql`select pg_stat_clear_snapshot()`.execute(check);
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(check);
        if (rows[0]!.waiting > 0) break;
        if (i > 200) throw new Error("the merge never waited on the job row");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // The merge holds no request row yet: taking it doesn't wait (or deadlock).
      await sql`select id from change_requests where id = ${tencent} for update nowait`.execute(
        check,
      );
    });
    await running.merge;

    const after = await readChangeRequest(db, tencent);
    expect(after.media_id).toBe(parentId);
    expect(after.segments).toMatchObject([{ season: 7, baseline: "tmdb" }]);
    const variant = await db
      .selectFrom("change_requests")
      .select("variant_id")
      .where("id", "=", tencent)
      .executeTakeFirstOrThrow();
    expect(variant.variant_id).not.toBe(sourceVariant!.id);
  });

  test("a pending evidence check can't be claimed while the merge rewrites its request, so its commit can't deadlock the merge (#229)", async () => {
    const { db, parentId, orphanId } = await setup(RUNNING_MAN_SPECIAL);
    const submitter = await ensureReviewAgentUser(db);
    // Both media have a 腾讯 原声 variant: the merge remaps the request onto the target's, taking
    // its row, before it rewrites the request's segments and queues its check.
    const variants = await db
      .insertInto("variants")
      .values([
        { media_id: orphanId, platform: "tencent", description: "原声" },
        { media_id: parentId, platform: "tencent", description: "原声" },
      ])
      .returning(["id", "media_id"])
      .execute();
    const sourceVariantId = variants.find((v) => v.media_id === orphanId)!.id;
    const tencent = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "pending_evidence",
      namespace: "tencent",
      nativeId: "mzc00200pending",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await db
      .updateTable("change_requests")
      .set({ variant_id: sourceVariantId })
      .where("id", "=", tencent)
      .execute();
    // A revision row on the source variant: the merge remaps it right after the request's variant.
    // Holding it pauses the merge at that point, its request row already taken.
    const parentAssociation = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", parentId)
      .executeTakeFirstOrThrow();
    const revision = await db
      .insertInto("association_revisions")
      .values({
        association_id: parentAssociation.id,
        revision_number: 99,
        variant_id: sourceVariantId,
        status: "confirmed",
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // Not leased yet when the merge starts: the check is still waiting in the queue.
    await enqueueJob(db, {
      jobType: EVIDENCE_CHECK_JOB_TYPE,
      payload: { changeRequestId: tencent },
      dedupeKey: `${EVIDENCE_CHECK_JOB_TYPE}:${tencent}`,
      runAfter: new Date("2026-11-30T11:00:00Z"),
    });

    const waitForLockWaits = async (trx: typeof db, count: number) => {
      for (let i = 0; ; i += 1) {
        // pg_stat_activity is read once per transaction unless its snapshot is cleared.
        await sql`select pg_stat_clear_snapshot()`.execute(trx);
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(trx);
        if (rows[0]!.waiting >= count) return;
        if (i > 200) throw new Error(`fewer than ${count} sessions ever waited on a lock`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const running: { merge?: Promise<unknown>; commits: Promise<unknown>[]; claimed: unknown[] } = {
      commits: [],
      claimed: [],
    };
    await db.transaction().execute(async (blocker) => {
      await blocker
        .selectFrom("association_revisions")
        .select("id")
        .where("id", "=", revision.id)
        .forUpdate()
        .execute();
      running.merge = mergeMedia(db, {
        sourceMediaId: orphanId,
        targetMediaId: parentId,
        actorUserId: null,
        now: new Date("2026-11-30T11:42:00Z"),
      });
      await waitForLockWaits(blocker, 1);

      // A worker polls the queue mid-merge.
      const claimed = await claimDueJobs(db, {
        now: new Date("2026-11-30T11:41:00Z"),
        batchSize: 1,
        leaseDurationMs: 5 * 60_000,
        jobTypes: [EVIDENCE_CHECK_JOB_TYPE],
      });
      running.claimed = claimed;
      // Had it got the check, its commit holds the job row and waits on the request row, as an
      // evidence check's does; the merge then waits on the job row to queue the check again.
      running.commits = claimed.map((job) =>
        completeJobWithFencing(db, {
          jobId: job.id,
          leaseGeneration: job.leaseGeneration,
          result: { decision: "approved" },
          now: new Date("2026-11-30T11:41:30Z"),
          onCommit: async (trx) => {
            await trx
              .selectFrom("change_requests")
              .select("id")
              .where("id", "=", tencent)
              .forUpdate()
              .execute();
          },
        }),
      );
      await waitForLockWaits(blocker, 1 + running.commits.length);
    });

    const settled = await Promise.allSettled([running.merge!, ...running.commits]);
    expect(settled.filter((s) => s.status === "rejected")).toEqual([]);
    // The merge held the check: the worker skipped it.
    expect(running.claimed).toEqual([]);

    const after = await readChangeRequest(db, tencent);
    expect(after.media_id).toBe(parentId);
    expect(after.status).toBe("pending_evidence");
    expect(after.segments).toMatchObject([{ season: 7, baseline: "tmdb" }]);
    // One check, still queued, runs on the moved request.
    expect(await activeEvidenceChecks(db, tencent)).toEqual([
      { payload: { changeRequestId: tencent }, status: "pending" },
    ]);
    const [job] = await claimDueJobs(db, {
      now: new Date("2026-11-30T11:43:00Z"),
      batchSize: 1,
      leaseDurationMs: 5 * 60_000,
      jobTypes: [EVIDENCE_CHECK_JOB_TYPE],
    });
    expect(job).toMatchObject({ status: "leased", attempts: 1 });
  });

  test("an evidence check running when the merge moves its request can't commit its result", async () => {
    const { db, parentId, orphanId } = await setup(RUNNING_MAN_SPECIAL);
    const submitter = await ensureReviewAgentUser(db);
    const tencent = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "pending_evidence",
      namespace: "tencent",
      nativeId: "mzc00200inflight",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await enqueueJob(db, {
      jobType: EVIDENCE_CHECK_JOB_TYPE,
      payload: { changeRequestId: tencent },
      dedupeKey: `${EVIDENCE_CHECK_JOB_TYPE}:${tencent}`,
      runAfter: new Date("2026-11-30T11:00:00Z"),
      // Its last attempt: the run the merge discards must not use it up.
      maxAttempts: 1,
    });
    // A worker took the check and is evaluating the Douban season-1 snapshot.
    const [leased] = await claimDueJobs(db, {
      now: new Date("2026-11-30T11:40:00Z"),
      batchSize: 1,
      leaseDurationMs: 5 * 60_000,
      jobTypes: [EVIDENCE_CHECK_JOB_TYPE],
    });
    expect(leased).toMatchObject({ status: "leased", attempts: 1, maxAttempts: 1 });

    await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      now: new Date("2026-11-30T11:42:00Z"),
    });

    // Its gate pass was for Douban season 1; the request is now TMDB season 7.
    const stale = await completeJobWithFencing(db, {
      jobId: leased!.id,
      leaseGeneration: leased!.leaseGeneration,
      result: { decision: "approved" },
      now: new Date("2026-11-30T11:43:00Z"),
      onCommit: async (trx) => {
        await trx
          .updateTable("change_requests")
          .set({ status: "approved" })
          .where("id", "=", tencent)
          .execute();
      },
    });
    expect(stale).toEqual({ applied: false, reason: "stale_generation_or_already_completed" });

    const after = await readChangeRequest(db, tencent);
    expect(after.status).toBe("pending_evidence");
    expect(after.segments).toMatchObject([{ season: 7, baseline: "tmdb" }]);
    expect(after.evidence).toHaveProperty("mediaMerge");
    // The same job is queued again, its discarded attempt refunded, and checks the moved request.
    const rerun = await db
      .selectFrom("background_jobs")
      .select(["id", "status", "lease_generation", "attempts"])
      .where("dedupe_key", "=", `${EVIDENCE_CHECK_JOB_TYPE}:${tencent}`)
      .execute();
    expect(rerun).toEqual([
      {
        id: leased!.id,
        status: "pending",
        lease_generation: leased!.leaseGeneration + 1,
        attempts: 0,
      },
    ]);
    const [reclaimed] = await claimDueJobs(db, {
      now: new Date("2026-11-30T11:44:00Z"),
      batchSize: 1,
      leaseDurationMs: 5 * 60_000,
      jobTypes: [EVIDENCE_CHECK_JOB_TYPE],
    });
    expect(reclaimed).toMatchObject({ id: leased!.id, status: "leased", attempts: 1 });
  });

  test("a same-baseline target still moves requests when the entry lands on another season", async () => {
    const { db, parentId, orphanId, orphanDouban } = await setup(RUNNING_MAN_SPECIAL);
    // The parent is itself in Douban coordinates: both sides share the baseline, not the season.
    await db.updateTable("media").set({ baseline: "douban" }).where("id", "=", parentId).execute();
    const submitter = await ensureReviewAgentUser(db);
    const youku = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "youku",
      nativeId: "cdbf205f0dfd463da835",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1, baseline: "douban" },
      ],
      evidence: { catalog: DOUBAN_CATALOG },
    });

    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      now: new Date("2026-11-30T11:42:00Z"),
    });
    expect(result).toMatchObject({ reassignedSeason: 7, migratedChangeRequestCount: 1 });
    expect(await mergedSegments(db, orphanDouban)).toMatchObject([
      { season: 7, baseline: "douban" },
    ]);

    const after = await readChangeRequest(db, youku);
    expect(after.media_id).toBe(parentId);
    expect(after.segments).toMatchObject([{ season: 7, baseline: "douban", episodeEnd: 8 }]);
    expect(after.status).toBe("pending_evidence");
    expect(after.evidence).not.toHaveProperty("catalog");
    expect(after.evidence).toMatchObject({
      mediaMerge: {
        sourceBaseline: "douban",
        targetBaseline: "douban",
        seasonReassigned: true,
        season: 7,
        previousSegments: [{ season: 1, baseline: "douban" }],
      },
    });
    expect((after.evidence as { mediaMerge: { note: string } }).mediaMerge.note).toContain(
      "same douban baseline",
    );
    expect(await activeEvidenceChecks(db, youku)).toHaveLength(1);
  });

  test("when the entry can't be placed, moved requests say they are in its own season 1 (#213)", async () => {
    const { db, parentId, orphanId } = await setup(RUNNING_MAN_TWO_IN_A_YEAR);
    const submitter = await ensureReviewAgentUser(db);
    const youku = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "youku",
      nativeId: "cdbf205f0dfd463da835",
      targetExternalKey: "douban:38993119",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 4, targetEpisodeStart: 4, baseline: "douban" },
      ],
      evidence: { catalog: DOUBAN_CATALOG },
    });

    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
    });
    expect(result).toMatchObject({ reassignedSeason: null, migratedChangeRequestCount: 1 });

    const after = await readChangeRequest(db, youku);
    expect(after.media_id).toBe(parentId);
    expect(after.segments).toMatchObject([{ season: 1, baseline: "douban" }]);
    // Still in the entry's coordinates, so the entry's catalog still describes it.
    expect(after.status).toBe("needs_review");
    expect(await activeEvidenceChecks(db, youku)).toEqual([]);
    expect(after.evidence).toMatchObject({
      catalog: DOUBAN_CATALOG,
      mediaMerge: {
        sourceMediaId: orphanId,
        targetMediaId: parentId,
        sourceBaseline: "douban",
        targetBaseline: "tmdb",
        seasonReassigned: false,
      },
    });
    expect((after.evidence as { mediaMerge: { note: string } }).mediaMerge.note).toContain(
      "not the target's season 1",
    );
  });
});

// #225: production state after #206. 「花儿与少年」 f2c38ebf was built from a Douban entry, so it keeps
// the Douban baseline while TMDB sync (tv:121876) rewrote its seasons; its season 1 carries Douban
// 37817080 (《花儿与少年 第八季》) as S1 E1–13, flagged, from an earlier merge.
const HUAER_SEASONS: Season[] = [
  { season: 0, episodeCount: 212, airYear: 2022 },
  { season: 1, episodeCount: 8, airYear: 2014 },
  { season: 2, episodeCount: 11, airYear: 2015 },
  { season: 3, episodeCount: 12, airYear: 2017 },
  { season: 4, episodeCount: 12, airYear: 2022 },
  { season: 5, episodeCount: 18, airYear: 2023 },
  { season: 6, episodeCount: 23, airYear: 2024 },
  { season: 7, episodeCount: 23, airYear: 2025 },
  { season: 8, episodeCount: 19, airYear: 2026 },
];
// 「一年一度喜剧大赛」 tv:136503: TMDB lists season 2's 12 期 as 23 上/下 parts. Season 1 is a stand-in.
const COMEDY_SEASONS: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2021 },
  { season: 2, episodeCount: 23, airYear: 2022 },
];

interface DoubanParent {
  title: string;
  year: number;
  seasons: Season[];
  tmdb: string;
  imdb?: string;
  douban: Array<{ id: string; season: number; episodeEnd: number | null; needsReview?: boolean }>;
}

const HUAER: DoubanParent = {
  title: "花儿与少年",
  year: 2014,
  seasons: HUAER_SEASONS,
  tmdb: "tv:121876",
  imdb: "tt4721732",
  douban: [{ id: "37817080", season: 1, episodeEnd: 13, needsReview: true }],
};
const COMEDY: DoubanParent = {
  title: "一年一度喜剧大赛",
  year: 2021,
  seasons: COMEDY_SEASONS,
  tmdb: "tv:136503",
  douban: [{ id: "35467072", season: 1, episodeEnd: 12 }],
};

async function seedDoubanParent(
  db: Db,
  parent: DoubanParent,
  orphan: { title: string; year: number; douban: string; episodes: number },
) {
  const parentRow = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: parent.title,
      original_title: parent.title,
      year: parent.year,
      seasons: JSON.stringify(parent.seasons),
      created_at: new Date("2026-11-29T05:10:48Z"),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orphanRow = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: orphan.title,
      original_title: orphan.title,
      year: orphan.year,
      seasons: JSON.stringify([{ season: 1, episodeCount: orphan.episodes, airYear: orphan.year }]),
      created_at: new Date("2026-11-30T15:30:43Z"),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const ids = [
    { namespace: "tmdb" as const, native_id: parent.tmdb },
    ...(parent.imdb ? [{ namespace: "imdb" as const, native_id: parent.imdb }] : []),
  ];
  await db
    .insertInto("associations")
    .values(
      ids.map((ext) => ({
        ...ext,
        media_id: parentRow.id,
        is_external_id: true,
        status: "confirmed" as const,
      })),
    )
    .execute();
  const addDouban = async (
    mediaId: string,
    nativeId: string,
    season: number,
    episodeEnd: number | null,
    needsReview = false,
  ) => {
    const row = await db
      .insertInto("associations")
      .values({ media_id: mediaId, namespace: "douban", native_id: nativeId, status: "confirmed" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: row.id,
        season,
        episode_start: 1,
        episode_end: episodeEnd,
        target_episode_start: 1,
        baseline: "douban",
        needs_review: needsReview,
      })
      .execute();
    return row.id;
  };
  for (const d of parent.douban)
    await addDouban(parentRow.id, d.id, d.season, d.episodeEnd, d.needsReview);
  const orphanDouban = await addDouban(orphanRow.id, orphan.douban, 1, orphan.episodes);
  return { parentId: parentRow.id, orphanId: orphanRow.id, orphanDouban };
}

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select([
      "season",
      "episode_start",
      "episode_end",
      "target_episode_start",
      "baseline",
      "non_linear",
      "needs_review",
    ])
    .where("association_id", "=", associationId)
    .execute();
}

async function mergedInto(db: Db, mediaId: string) {
  const row = await db
    .selectFrom("media")
    .select("merged_into_media_id")
    .where("id", "=", mediaId)
    .executeTakeFirstOrThrow();
  return row.merged_into_media_id;
}

describe("Douban per-season entries of a Douban-baseline TMDB parent (#225)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }

  test("TMDB parts of one episode place a season the entry names; other years, specials and folded cours don't", () => {
    const place = (title: string, episodes: number, airYear: number, seasons: Season[]) =>
      placeCatalogEntrySeason(
        { baseline: "douban", seasons: [{ season: 1, episodeCount: episodes, airYear }], title },
        { baseline: "douban", seasons },
      );
    expect(place("花儿与少年 第二季", 11, 2015, HUAER_SEASONS)).toEqual({
      season: 2,
      rule: "same_year_and_count",
    });
    expect(place("花儿与少年 第三季", 12, 2017, HUAER_SEASONS)).toEqual({
      season: 3,
      rule: "same_year_and_count",
    });
    expect(place("一年一度喜剧大赛 第二季", 12, 2022, COMEDY_SEASONS)).toEqual({
      season: 2,
      rule: "split_episodes",
      entryEpisodes: 12,
    });
    expect(place("一年一度喜剧大赛 Season 2", 12, 2022, COMEDY_SEASONS)).toMatchObject({
      season: 2,
    });

    expect(isSplitEpisodeCount(12, 23)).toBe(true);
    expect(isSplitEpisodeCount(12, 24)).toBe(true);
    expect(isSplitEpisodeCount(12, 25)).toBe(true);
    expect(isSplitEpisodeCount(10, 30)).toBe(true);
    expect(isSplitEpisodeCount(12, 20)).toBe(false);
    expect(isSplitEpisodeCount(12, 12)).toBe(false);
    expect(isSplitEpisodeCount(2, 4)).toBe(false);
    expect(titleSeasonNumber("某节目 第十二季")).toBe(12);
    expect(titleSeasonNumber("某节目 第二十季")).toBe(20);
    expect(titleSeasonNumber("某节目")).toBeNull();

    // The count fits, but the entry names no season, or another one: TMDB may have folded two
    // cours into one season (「咒术回战」, 24 on Douban, 47 in TMDB S1 2020).
    expect(
      place("咒术回战", 24, 2020, [{ season: 1, episodeCount: 47, airYear: 2020 }]),
    ).toBeNull();
    expect(place("一年一度喜剧大赛 第三季", 12, 2022, COMEDY_SEASONS)).toBeNull();
    // 《疾风劲草》: the same title 40 years apart is another show.
    expect(
      place("疾风劲草 第二季", 20, 2027, [
        { season: 1, episodeCount: 20, airYear: 1987 },
        { season: 2, episodeCount: 40, airYear: 1988 },
      ]),
    ).toBeNull();
    // Season 0 specials never take an entry, even with a split-looking count.
    expect(
      place("某节目 第零季", 6, 2026, [
        { season: 0, episodeCount: 12, airYear: 2026 },
        { season: 1, episodeCount: 6, airYear: 2020 },
      ]),
    ).toBeNull();
  });

  test.each([
    ["花儿与少年 第二季", 2015, "26261188", 11, 2],
    ["花儿与少年 第三季", 2017, "26789755", 12, 3],
  ] as const)(
    "%s merges into the parent's season past its flagged Douban S1 E1–13",
    async (title, year, douban, episodes, season) => {
      const db = await freshDb();
      const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, HUAER, {
        title,
        year,
        douban,
        episodes,
      });
      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_225",
      });
      expect(result).toMatchObject({
        merged: true,
        sourceMediaId: orphanId,
        targetMediaId: parentId,
      });
      expect(await segmentsOf(db, orphanDouban)).toEqual([
        {
          season,
          episode_start: 1,
          episode_end: episodes,
          target_episode_start: 1,
          baseline: "douban",
          non_linear: false,
          needs_review: false,
        },
      ]);
    },
  );

  test("「一年一度喜剧大赛 第二季」 covers TMDB's split season 2 whole, without positions", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, COMEDY, {
      title: "一年一度喜剧大赛 第二季",
      year: 2022,
      douban: "35699688",
      episodes: 12,
    });
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_225",
      }),
    ).toMatchObject({ merged: true, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: true,
        needs_review: false,
      },
    ]);
  });

  test.each([
    // 《疾风劲草》 1987 and the 2027 show of the same name.
    [
      "another year",
      { title: "疾风劲草", year: 1987, seasons: [{ season: 1, episodeCount: 20, airYear: 1987 }] },
      { title: "疾风劲草", year: 2027, episodes: 20 },
      "year_mismatch",
    ],
    // A spin-off airing the same year as a regular season with its count.
    [
      "a spin-off",
      { title: "奔跑吧", year: 2017, seasons: [{ season: 1, episodeCount: 12, airYear: 2020 }] },
      { title: "奔跑吧·特别篇", year: 2020, episodes: 12 },
      "title_mismatch",
    ],
    // Only a season 0 special shares its year: no placement, and the entry's own season 1 is not
    // the parent's season 1.
    [
      "only a season 0 special",
      {
        title: "花儿与少年",
        year: 2014,
        seasons: [
          { season: 0, episodeCount: 4, airYear: 2015 },
          { season: 1, episodeCount: 8, airYear: 2014 },
        ],
      },
      { title: "花儿与少年 第二季", year: 2015, episodes: 4 },
      "season_episode_count_mismatch",
    ],
  ] as const)("an entry for %s stays apart", async (_, parent, orphan, blockReason) => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
      db,
      { ...parent, seasons: [...parent.seasons], tmdb: "tv:1", douban: [] },
      { ...orphan, douban: "1000" },
    );
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_225",
      }),
    ).toMatchObject({ merged: false, blockReason });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });

  // What exploration wrote for 《花儿与少年 第二季》: the TMDB entry's IMDb is the parent's, matched
  // by titles. The reason is the one this issue found; production lost it to `invalid_alert_target`.
  const explorationAlert = (orphanId: string, parentId: string, extra: object = {}) => ({
    alert_type: "agent_external_id_conflict",
    media_id: orphanId,
    status: "open" as const,
    details: JSON.stringify({
      namespace: "imdb",
      nativeId: "tt4721732",
      otherMediaId: parentId,
      matchedBy: { identityChain: "花儿与少年 第二季" },
      autoMergeBlockedReason: "season_episode_count_mismatch",
      autoMergeCheckedAt: "2026-11-30T15:31:46.000Z",
      jobId: "d1d0d5b9-59fa-435a-a09b-e9d34fd754c2",
      ...extra,
    }),
  });

  function huaerGateway(calls: string[]): TmdbGateway {
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    return {
      async findByImdbId(imdbId) {
        calls.push(`find:${imdbId}`);
        return imdbId === "tt4721732" ? [{ type: "tv", id: "121876" }] : [];
      },
      async fetchMediaSnapshotAndExternalIds(type, id) {
        calls.push(`fetch:${type}:${id}`);
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: "花儿与少年",
            originalTitle: "花儿与少年",
            year: 2014,
            seasons: HUAER_SEASONS,
          },
          externalIds: { tmdb: "tv:121876", imdb: "tt4721732", tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
  }

  test("convergence retries exploration's title-matched IMDb conflict and merges onto season 2", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, HUAER, {
      title: "花儿与少年 第二季",
      year: 2015,
      douban: "26261188",
      episodes: 11,
    });
    const alert = await db
      .insertInto("review_alerts")
      .values(explorationAlert(orphanId, parentId))
      .returning("id")
      .executeTakeFirstOrThrow();
    const calls: string[] = [];
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-11-30T17:00:00Z"),
      tmdbGateway: huaerGateway(calls),
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(calls).toEqual(["find:tt4721732", "fetch:tv:121876"]);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([
      { season: 2, episode_end: 11, baseline: "douban", needs_review: false },
    ]);
    const row = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });

  test("a blocked retry keeps the writer's reason and records its own beside it", async () => {
    const db = await freshDb();
    const { parentId, orphanId } = await seedDoubanParent(db, HUAER, {
      title: "花儿与少年 第二季",
      year: 2015,
      douban: "26261188",
      episodes: 11,
    });
    // A lock on the parent's Douban entry blocks any automatic merge.
    await db
      .updateTable("associations")
      .set({ locked: true })
      .where("media_id", "=", parentId)
      .where("namespace", "=", "douban")
      .execute();
    const [blocked, malformed] = await db
      .insertInto("review_alerts")
      .values([
        explorationAlert(orphanId, parentId),
        explorationAlert(orphanId, parentId, { matchedBy: { identityChain: "" } }),
      ])
      .returning("id")
      .execute();
    await convergeDuplicateMedia(db, {
      now: new Date("2026-11-30T17:00:00Z"),
      tmdbGateway: huaerGateway([]),
    });
    const read = (id: string) =>
      db
        .selectFrom("review_alerts")
        .select(["status", "details"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    expect(await read(blocked!.id)).toMatchObject({
      status: "open",
      details: {
        autoMergeBlockedReason: "season_episode_count_mismatch",
        lastAutoMergeBlockedReason: "locked_association",
      },
    });
    expect(await read(malformed!.id)).toMatchObject({
      status: "resolved",
      details: {
        autoMergeBlockedReason: "season_episode_count_mismatch",
        lastAutoMergeBlockedReason: "invalid_alert_target",
      },
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});

describe("Change requests moved with a split-parts entry (#225)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  test("a same-baseline entry placed on the target's season 1 by split parts still rewrites and rechecks its requests", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    // TMDB lists the 12 期 of season 1 as 23 上/下 parts; the parent keeps the Douban baseline.
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
      db,
      {
        title: "某综艺",
        year: 2022,
        seasons: [
          { season: 1, episodeCount: 23, airYear: 2022 },
          { season: 2, episodeCount: 12, airYear: 2023 },
        ],
        tmdb: "tv:2",
        douban: [],
      },
      { title: "某综艺 第一季", year: 2022, douban: "2000", episodes: 12 },
    );
    const submitter = await ensureReviewAgentUser(db);
    const youkuSegments = [
      { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "douban" },
    ] as const;
    const youku = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "youku",
      nativeId: "splitparts",
      targetExternalKey: "douban:2000",
      segments: [...youkuSegments],
      evidence: { gate: { conflicts: [] }, catalog: DOUBAN_CATALOG },
    });

    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      now: new Date("2026-11-30T11:42:00Z"),
    });
    expect(result).toMatchObject({ reassignedSeason: 1, migratedChangeRequestCount: 1 });
    expect(await segmentsOf(db, orphanDouban)).toEqual([
      {
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: true,
        needs_review: false,
      },
    ]);

    const after = await readChangeRequest(db, youku);
    expect(after.media_id).toBe(parentId);
    expect(after.segments).toEqual([
      {
        season: 1,
        episodeStart: 1,
        episodeEnd: null,
        targetEpisodeStart: 1,
        baseline: "douban",
        nonLinear: true,
        needsReview: false,
      },
    ]);
    expect(after.status).toBe("pending_evidence");
    expect(after.evidence).not.toHaveProperty("catalog");
    expect(await activeEvidenceChecks(db, youku)).toEqual([
      { payload: { changeRequestId: youku }, status: "pending" },
    ]);
    expect(after.evidence).toMatchObject({
      mediaMerge: {
        seasonReassigned: true,
        season: 1,
        rule: "split_episodes",
        evidenceRechecked: true,
        previousStatus: "needs_review",
      },
    });
  });
});

describe("Change requests moved with a 年番 numbered on in one season (#241)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  test("a same-baseline 年番 merged onto season 1 from E53 shifts its pending requests too", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    // The parent keeps the Douban baseline, one season of 115 numbered on across years.
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
      db,
      {
        title: "牧神记",
        year: 2024,
        seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
        tmdb: "tv:236534",
        douban: [],
      },
      { title: "牧神记 年番2", year: 2025, douban: "37449251", episodes: 52 },
    );
    const submitter = await ensureReviewAgentUser(db);
    const youku = await insertChangeRequest(db, {
      mediaId: orphanId,
      submitterUserId: submitter,
      status: "needs_review",
      namespace: "youku",
      nativeId: "year2feature",
      targetExternalKey: "douban:37449251",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 52, targetEpisodeStart: 1, baseline: "douban" },
      ],
      evidence: { gate: { conflicts: [] }, catalog: DOUBAN_CATALOG },
    });

    const result = await mergeMedia(db, {
      sourceMediaId: orphanId,
      targetMediaId: parentId,
      actorUserId: null,
      targetSeason: 1,
      targetEpisodeStart: 53,
      now: new Date("2026-12-01T11:00:00Z"),
    });
    expect(result).toMatchObject({ reassignedSeason: 1, migratedChangeRequestCount: 1 });
    expect(await mergedSegments(db, orphanDouban)).toEqual([
      { season: 1, episode_start: 53, episode_end: 104, baseline: "douban", needs_review: false },
    ]);

    const after = await readChangeRequest(db, youku);
    expect(after.media_id).toBe(parentId);
    expect(after.segments).toEqual([
      {
        season: 1,
        episodeStart: 53,
        episodeEnd: 104,
        targetEpisodeStart: 1,
        baseline: "douban",
        nonLinear: false,
        needsReview: false,
      },
    ]);
    expect(after.status).toBe("pending_evidence");
    expect(after.evidence).toMatchObject({
      mediaMerge: { seasonReassigned: true, season: 1, episodeOffset: 52, evidenceRechecked: true },
    });
  });
});

describe("Platform collections covering part of a split-parts entry (#225)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  test("only a segment covering the whole entry becomes the whole season; parts stay, flagged", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, COMEDY, {
      title: "一年一度喜剧大赛 第二季",
      year: 2022,
      douban: "35699688",
      episodes: 12,
    });
    const variant = await db
      .insertInto("variants")
      .values({ media_id: orphanId, platform: "tencent", description: "原声" })
      .returning("id")
      .executeTakeFirstOrThrow();
    // Two collections of 期 1–6 and 7–12, and one of the whole season with an open end.
    const addTencent = async (nativeId: string, start: number, end: number | null) => {
      const row = await db
        .insertInto("associations")
        .values({
          media_id: orphanId,
          namespace: "tencent",
          native_id: nativeId,
          variant_id: variant.id,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: 1,
          episode_start: start,
          episode_end: end,
          target_episode_start: 1,
          baseline: "douban",
        })
        .execute();
      return row.id;
    };
    const firstHalf = await addTencent("mzcfirsthalf", 1, 6);
    const secondHalf = await addTencent("mzcsecondhalf", 7, 12);

    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_225",
      }),
    ).toMatchObject({ merged: true, targetMediaId: parentId });

    expect(await segmentsOf(db, orphanDouban)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: true,
        needs_review: false,
      },
    ]);
    // Which of TMDB's 23 parts 期 7–12 are can't be told: no wider claim, and flagged.
    expect(await segmentsOf(db, firstHalf)).toEqual([
      {
        season: 2,
        episode_start: 1,
        episode_end: 6,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: true,
        needs_review: true,
      },
    ]);
    expect(await segmentsOf(db, secondHalf)).toEqual([
      {
        season: 2,
        episode_start: 7,
        episode_end: 12,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: true,
        needs_review: true,
      },
    ]);
  });

  test("the same split rewrite applies to moved change requests", () => {
    const placement = placeCatalogEntrySeason(
      {
        baseline: "douban",
        seasons: [{ season: 1, episodeCount: 12, airYear: 2022 }],
        title: "一年一度喜剧大赛 第二季",
      },
      { baseline: "douban", seasons: COMEDY_SEASONS },
    )!;
    const seg = (episodeStart: number, episodeEnd: number | null) => ({
      season: 1,
      episodeStart,
      episodeEnd,
      targetEpisodeStart: 1,
      baseline: "douban" as const,
      nonLinear: false,
      needsReview: false,
    });
    expect(
      rebaseCatalogEntrySegments(
        [seg(1, 12), seg(1, null), seg(7, 12), seg(7, null)],
        "douban",
        placement,
        "douban",
      ),
    ).toEqual([
      { ...seg(1, null), season: 2, nonLinear: true },
      { ...seg(1, null), season: 2, nonLinear: true },
      { ...seg(7, 12), season: 2, nonLinear: true, needsReview: true },
      { ...seg(7, null), season: 2, nonLinear: true, needsReview: true },
    ]);
  });
});

// #262: the parent was built from a Douban entry and later took a confirmed TMDB ID, but TMDB sync
// hasn't rewritten its seasons: they list only its Douban season 1, not TMDB's later seasons.
const HANADAN_TMDB: Season[] = [
  { season: 0, episodeCount: 1, airYear: 2008 },
  { season: 1, episodeCount: 9, airYear: 2005 },
  { season: 2, episodeCount: 11, airYear: 2007 },
];
const HANADAN: DoubanParent = {
  title: "花样男子",
  year: 2005,
  seasons: [{ season: 1, episodeCount: 9, airYear: 2005 }],
  tmdb: "tv:17438",
  douban: [{ id: "1418200", season: 1, episodeEnd: 9 }],
};
const BLOODHOUNDS_TMDB: Season[] = [
  { season: 1, episodeCount: 8, airYear: 2023 },
  { season: 2, episodeCount: 7, airYear: 2026 },
];
const BLOODHOUNDS: DoubanParent = {
  title: "猎犬",
  year: 2023,
  seasons: [{ season: 1, episodeCount: 8, airYear: 2023 }],
  tmdb: "tv:127529",
  douban: [{ id: "35314632", season: 1, episodeEnd: 8 }],
};

describe("Douban per-season entries of a parent whose seasons predate its TMDB ID (#262)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }
  const own = (episodes: number, airYear: number): Season[] => [
    { season: 1, episodeCount: episodes, airYear },
  ];

  test("TMDB's seasons place the entry when the parent's own don't and TMDB only adds to them", () => {
    const place = (
      title: string,
      episodes: number,
      airYear: number,
      parent: Season[],
      tmdb: Season[] | null,
    ) =>
      placeCatalogEntrySeasonWithTmdb(
        { baseline: "douban", seasons: own(episodes, airYear), title },
        { baseline: "douban", seasons: parent },
        tmdb,
      );
    expect(place("花样男子2", 11, 2007, HANADAN.seasons, HANADAN_TMDB)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: HANADAN_TMDB,
      targetPlacement: null,
    });
    expect(place("猎犬 第二季", 7, 2026, BLOODHOUNDS.seasons, BLOODHOUNDS_TMDB)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: BLOODHOUNDS_TMDB,
      targetPlacement: null,
    });
    // The parent's own seasons come first; without TMDB's, nothing changes.
    expect(place("花样男子", 9, 2005, HANADAN.seasons, HANADAN_TMDB)).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: null,
      targetPlacement: null,
    });
    const none = { placement: null, seasons: null, targetPlacement: null };
    expect(place("花样男子2", 11, 2007, HANADAN.seasons, null)).toEqual(none);
    // TMDB contradicting a season the parent lists is no structure to take: the parent keeps its
    // own season and gains only TMDB's others (#291).
    expect(place("花样男子2", 11, 2007, own(10, 2005), HANADAN_TMDB)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: [HANADAN_TMDB[0], ...own(10, 2005), HANADAN_TMDB[2]],
      targetPlacement: null,
    });
    // Nor does the entry land on the season the parent lists itself.
    expect(place("花样男子", 9, 2005, own(10, 2005), HANADAN_TMDB)).toEqual(none);
    // 《快乐老友记 第二季》: 12 期 on Douban, 15 in TMDB's same-year season 2.
    expect(
      place("快乐老友记 第二季", 12, 2025, own(10, 2024), [
        { season: 1, episodeCount: 10, airYear: 2024 },
        { season: 2, episodeCount: 15, airYear: 2025 },
      ]),
    ).toEqual(none);
    // 《疾风劲草》 of 1987 against the 2027 show of the same name.
    expect(place("疾风劲草", 20, 1987, own(20, 2027), own(20, 2027))).toEqual(none);
    // Only TMDB's season 0 special shares the entry's year and count.
    expect(place("花样男子 特别篇", 1, 2008, HANADAN.seasons, HANADAN_TMDB)).toEqual(none);

    expect(titlesWithoutPlacedSeasonNumber(["花样男子2", "花より男子2（リターンズ）"], 2)).toEqual([
      "花样男子",
    ]);
    expect(titlesWithoutPlacedSeasonNumber(["花样男子2"], 3)).toEqual([]);
    expect(titlesWithoutPlacedSeasonNumber(["某剧1"], 1)).toEqual([]);
    expect(titlesWithoutPlacedSeasonNumber(["花样男子2"], null)).toEqual([]);
    expect(titlesWithoutPlacedSeasonNumber(["2046"], 46)).toEqual([]);
  });

  function tmdbGateway(calls: string[], parent: DoubanParent, seasons: Season[]): TmdbGateway {
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    return {
      findByImdbId: unexpected,
      async fetchMediaSnapshotAndExternalIds(type, id) {
        calls.push(`fetch:${type}:${id}`);
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: parent.title,
            originalTitle: parent.title,
            year: parent.year,
            seasons,
          },
          externalIds: { tmdb: parent.tmdb, imdb: null, tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
  }

  // What exploration wrote: the TMDB entry it matched by titles is held by the parent.
  const tmdbAlert = (orphanId: string, parentId: string, tmdb: string) => ({
    alert_type: "agent_external_id_conflict",
    media_id: orphanId,
    status: "open" as const,
    details: JSON.stringify({
      namespace: "tmdb",
      nativeId: tmdb,
      otherMediaId: parentId,
      matchedBy: { identityChain: "title" },
      autoMergeBlockedReason: "season_episode_count_mismatch",
      autoMergeCheckedAt: "2026-12-01T08:26:52.000Z",
    }),
  });

  async function seasonsOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("seasons")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.seasons;
  }

  test.each([
    ["花样男子2", 2007, "1937077", 11, HANADAN, HANADAN_TMDB],
    ["猎犬 第二季", 2026, "36884329", 7, BLOODHOUNDS, BLOODHOUNDS_TMDB],
  ] as const)(
    "convergence merges %s onto TMDB's season 2 and gives the parent TMDB's seasons",
    async (title, year, douban, episodes, parent, tmdbSeasons) => {
      const db = await freshDb();
      const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, parent, {
        title,
        year,
        douban,
        episodes,
      });
      // Without TMDB's seasons the entry's season 1 is compared with the parent's, as before.
      expect(
        await verifyAndAutoMergeDuplicateMedia(db, {
          mediaIdA: orphanId,
          mediaIdB: parentId,
          actorUserId: null,
          reason: "test_262",
        }),
      ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });

      const alert = await db
        .insertInto("review_alerts")
        .values(tmdbAlert(orphanId, parentId, parent.tmdb))
        .returning("id")
        .executeTakeFirstOrThrow();
      const calls: string[] = [];
      const result = await convergeDuplicateMedia(db, {
        now: new Date("2026-12-01T17:00:00Z"),
        tmdbGateway: tmdbGateway(calls, parent, tmdbSeasons),
      });
      expect(result.mergedPairs).toEqual([
        expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
      ]);
      expect(calls).toEqual([`fetch:${parent.tmdb}`]);
      expect(await mergedInto(db, orphanId)).toBe(parentId);
      expect(await segmentsOf(db, orphanDouban)).toEqual([
        {
          season: 2,
          episode_start: 1,
          episode_end: episodes,
          target_episode_start: 1,
          baseline: "douban",
          non_linear: false,
          needs_review: false,
        },
      ]);
      expect(await seasonsOf(db, parentId)).toEqual(tmdbSeasons);
      const row = await db
        .selectFrom("review_alerts")
        .select("status")
        .where("id", "=", alert.id)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("resolved");
    },
  );

  test.each([
    // 《快乐老友记 第二季》: 12 期 on Douban, 15 in TMDB's season 2 of the same year.
    [
      "a count no TMDB season has",
      { title: "快乐老友记", year: 2024, seasons: own(10, 2024), tmdb: "tv:3", douban: [] },
      [
        { season: 1, episodeCount: 10, airYear: 2024 },
        { season: 2, episodeCount: 15, airYear: 2025 },
      ],
      { title: "快乐老友记 第二季", year: 2025, episodes: 12 },
      "season_episode_count_mismatch",
    ],
    // 《疾风劲草》 of 1987 and 1991 against the 2027 show tv:300451.
    [
      "a same-name show of 1987",
      { title: "疾风劲草", year: 2027, seasons: own(20, 2027), tmdb: "tv:300451", douban: [] },
      own(20, 2027),
      { title: "疾风劲草", year: 1987, episodes: 20 },
      "year_mismatch",
    ],
    [
      "a same-name show of 1991",
      { title: "疾风劲草", year: 2027, seasons: own(20, 2027), tmdb: "tv:300451", douban: [] },
      own(20, 2027),
      { title: "疾风劲草", year: 1991, episodes: 40 },
      "season_episode_count_mismatch",
    ],
    // Only TMDB's season 0 special has the entry's year and count.
    [
      "a season 0 special",
      HANADAN,
      HANADAN_TMDB,
      { title: "花样男子 特别篇", year: 2008, episodes: 1 },
      "season_episode_count_mismatch",
    ],
    // TMDB lists the parent's season 1 with another count: the entry fitting TMDB's count there is
    // not the parent's own season 1 (#291). Nor is the parent's own 9-集 entry that season still
    // airing (#347): the entry places on no season.
    [
      "the parent's own season TMDB contradicts",
      HANADAN,
      [
        { season: 1, episodeCount: 10, airYear: 2005 },
        { season: 2, episodeCount: 11, airYear: 2007 },
      ],
      { title: "花样男子", year: 2005, episodes: 10 },
      "season_episode_count_mismatch",
    ],
  ] as const)(
    "an entry for %s stays apart",
    async (_, parent, tmdbSeasons, orphan, blockReason) => {
      const db = await freshDb();
      const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
        db,
        { ...parent, seasons: [...parent.seasons], douban: [...parent.douban] },
        { ...orphan, douban: "1000" },
      );
      expect(
        await verifyAndAutoMergeDuplicateMedia(db, {
          mediaIdA: orphanId,
          mediaIdB: parentId,
          actorUserId: null,
          reason: "test_262",
          targetTmdbSeasons: { nativeId: parent.tmdb, seasons: [...tmdbSeasons] },
        }),
      ).toMatchObject({ merged: false, blockReason });
      expect(await mergedInto(db, orphanId)).toBeNull();
      expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
      expect(await seasonsOf(db, parentId)).toEqual(parent.seasons);
    },
  );

  test("TMDB's seasons count only for the parent holding that series' ID", async () => {
    const db = await freshDb();
    const { parentId, orphanId } = await seedDoubanParent(db, HANADAN, {
      title: "花样男子2",
      year: 2007,
      douban: "1937077",
      episodes: 11,
    });
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_262",
        targetTmdbSeasons: { nativeId: "tv:99999", seasons: HANADAN_TMDB },
      }),
    ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });
    expect(await seasonsOf(db, parentId)).toEqual(HANADAN.seasons);
  });

  test("a direct merge places the entry on TMDB's seasons and gives them to the parent", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, HANADAN, {
      title: "花样男子2",
      year: 2007,
      douban: "1937077",
      episodes: 11,
    });
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_262",
        targetTmdbSeasons: { nativeId: HANADAN.tmdb, seasons: HANADAN_TMDB },
      }),
    ).toMatchObject({ merged: true, sourceMediaId: orphanId, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([
      { season: 2, episode_start: 1, episode_end: 11, baseline: "douban", needs_review: false },
    ]);
    expect(await seasonsOf(db, parentId)).toEqual(HANADAN_TMDB);
  });

  // #462: 「少年有点酷」 (75e95f32) is Douban-baseline, its own seasons only Douban 27068918's S1
  // (2017, 12 集), and holds tmdb:tv:136049 confirmed: S1 and S2 both 2017 at 12, named 「第 1 季」
  // 「第 2 季」. 「少年有点酷2」 (35712853, 2017, 12 集) is S2, not the parent's own S1.
  const COOL: DoubanParent = {
    title: "少年有点酷",
    year: 2017,
    seasons: [{ season: 1, episodeCount: 12, airYear: 2017 }],
    tmdb: "tv:136049",
    douban: [{ id: "27068918", season: 1, episodeEnd: 12 }],
  };
  const COOL_TMDB: Season[] = [
    { season: 1, episodeCount: 12, airYear: 2017 },
    { season: 2, episodeCount: 12, airYear: 2017 },
  ];

  test("少年有点酷2 merges onto the TMDB season its trailing number names, beside the parent's S1 (#462)", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, COOL, {
      title: "少年有点酷2",
      year: 2017,
      douban: "35712853",
      episodes: 12,
    });
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_462",
        targetTmdbSeasons: {
          nativeId: COOL.tmdb,
          seasons: COOL_TMDB,
          seasonNames: { 1: "第 1 季", 2: "第 2 季" },
          titles: ["少年有点酷"],
        },
      }),
    ).toMatchObject({ merged: true, sourceMediaId: orphanId, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([
      { season: 2, episode_start: 1, episode_end: 12, baseline: "douban", needs_review: false },
    ]);
    expect(await seasonsOf(db, parentId)).toEqual(COOL_TMDB);
  });

  test("少年有点酷 with no number still can't tell TMDB's two 2017 seasons apart (#462)", async () => {
    const db = await freshDb();
    const { parentId, orphanId } = await seedDoubanParent(db, COOL, {
      title: "少年有点酷",
      year: 2017,
      douban: "1000",
      episodes: 12,
    });
    const result = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_462",
      targetTmdbSeasons: { nativeId: COOL.tmdb, seasons: COOL_TMDB },
    });
    expect(result).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});

// #272: the parent is itself one later season's Douban entry. It holds the whole series' TMDB ID,
// confirmed, but lists its own entry as season 1: 「福尔摩斯：基本演绎法 第七季」 is TMDB S7 (2019, 13).
const ELEMENTARY_TMDB: Season[] = [
  { season: 1, episodeCount: 24, airYear: 2012 },
  { season: 2, episodeCount: 24, airYear: 2013 },
  { season: 3, episodeCount: 24, airYear: 2014 },
  { season: 4, episodeCount: 24, airYear: 2015 },
  { season: 5, episodeCount: 24, airYear: 2016 },
  { season: 6, episodeCount: 21, airYear: 2018 },
  { season: 7, episodeCount: 13, airYear: 2019 },
];
const ELEMENTARY: DoubanParent = {
  title: "福尔摩斯：基本演绎法 第七季",
  year: 2019,
  seasons: [{ season: 1, episodeCount: 13, airYear: 2019 }],
  tmdb: "tv:1415",
  douban: [{ id: "30220407", season: 1, episodeEnd: 13 }],
};
const ELEMENTARY_ORPHANS = [
  { title: "福尔摩斯：基本演绎法 第一季", year: 2012, douban: "10493928", episodes: 24 },
  { title: "福尔摩斯：基本演绎法 第二季", year: 2013, douban: "23019755", episodes: 24 },
  { title: "福尔摩斯：基本演绎法 第三季", year: 2014, douban: "25846039", episodes: 24 },
  { title: "福尔摩斯：基本演绎法 第四季", year: 2015, douban: "26387830", episodes: 24 },
  { title: "福尔摩斯：基本演绎法 第五季", year: 2016, douban: "26758757", episodes: 24 },
  { title: "福尔摩斯：基本演绎法 第六季", year: 2018, douban: "27043263", episodes: 21 },
];
// 「奇葩说」 tv:93550: S1 and S3–S6 as the issue lists them; S2's count is illustrative.
const QIPA_TMDB: Season[] = [
  { season: 1, episodeCount: 26, airYear: 2014 },
  { season: 2, episodeCount: 22, airYear: 2015 },
  { season: 3, episodeCount: 25, airYear: 2016 },
  { season: 4, episodeCount: 24, airYear: 2017 },
  { season: 5, episodeCount: 24, airYear: 2018 },
  { season: 6, episodeCount: 27, airYear: 2019 },
];
const QIPA: DoubanParent = {
  title: "奇葩说 第五季",
  year: 2018,
  seasons: [{ season: 1, episodeCount: 24, airYear: 2018 }],
  tmdb: "tv:93550",
  douban: [{ id: "30228909", season: 1, episodeEnd: 24 }],
};
const QIPA_S1 = { title: "奇葩说 第一季", year: 2014, douban: "26177736", episodes: 26 };
const QIPA_S4 = { title: "奇葩说 第四季", year: 2017, douban: "26747853", episodes: 24 };

// 「地球超新鲜」 tv:296202 (#279): 20 上/下 parts a season on TMDB, 10 期 on Douban; season 0 holds
// 178 extras.
const EARTH_TMDB: Season[] = [
  { season: 0, episodeCount: 178, airYear: 2025 },
  { season: 1, episodeCount: 20, airYear: 2025 },
  { season: 2, episodeCount: 20, airYear: 2026 },
];
const EARTH: DoubanParent = {
  title: "地球超新鲜 第二季",
  year: 2026,
  seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
  tmdb: "tv:296202",
  douban: [{ id: "37815373", season: 1, episodeEnd: 10 }],
};
const EARTH_S1 = { title: "地球超新鲜", year: 2025, douban: "37090502", episodes: 10 };

describe("Douban per-season entries of a parent that is itself a later season (#272)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }
  const own = (episodes: number, airYear: number): Season[] => [
    { season: 1, episodeCount: episodes, airYear },
  ];

  async function addOrphan(
    db: Db,
    orphan: { title: string; year: number; douban: string; episodes: number },
  ) {
    const media = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: orphan.title,
        original_title: orphan.title,
        year: orphan.year,
        seasons: JSON.stringify(own(orphan.episodes, orphan.year)),
        created_at: new Date("2026-12-02T05:26:41Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assoc = await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace: "douban",
        native_id: orphan.douban,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: assoc.id,
        season: 1,
        episode_start: 1,
        episode_end: orphan.episodes,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    return { orphanId: media.id, orphanDouban: assoc.id };
  }

  async function doubanOf(db: Db, mediaId: string, nativeId: string) {
    const row = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "douban")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seasonsOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("seasons")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.seasons;
  }

  const merge = (db: Db, orphanId: string, parentId: string, tmdb: string, seasons: Season[]) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_272",
      targetTmdbSeasons: { nativeId: tmdb, seasons },
    });

  test("the parent's own entry moves first to the TMDB season its title, year and count name", () => {
    const place = (
      orphan: { title: string; year: number; episodes: number },
      parent: { title: string; seasons: Season[] },
      tmdb: Season[] | null,
    ) =>
      placeCatalogEntrySeasonWithTmdb(
        { baseline: "douban", seasons: own(orphan.episodes, orphan.year), title: orphan.title },
        { baseline: "douban", seasons: parent.seasons, title: parent.title },
        tmdb,
      );
    ELEMENTARY_ORPHANS.forEach((orphan, i) => {
      expect(place(orphan, ELEMENTARY, ELEMENTARY_TMDB)).toEqual({
        placement: { season: i + 1, rule: "same_year_and_count" },
        seasons: ELEMENTARY_TMDB,
        targetPlacement: { season: 7, rule: "same_year_and_count" },
      });
    });
    expect(place(QIPA_S1, QIPA, QIPA_TMDB)).toMatchObject({
      placement: { season: 1 },
      targetPlacement: { season: 5 },
    });
    // 24 期 like the parent's own season 1, but of 2017: TMDB's season 4, never the parent's S1.
    expect(place(QIPA_S4, QIPA, QIPA_TMDB)).toMatchObject({
      placement: { season: 4 },
      targetPlacement: { season: 5 },
    });

    const none = { placement: null, seasons: null, targetPlacement: null };
    // No TMDB structure the parent holds.
    expect(place(QIPA_S4, QIPA, null)).toEqual(none);
    // A sibling whose year and count fit no TMDB season.
    const eighth = { title: "福尔摩斯：基本演绎法 第八季", year: 2020, episodes: 10 };
    expect(place(eighth, ELEMENTARY, ELEMENTARY_TMDB)).toEqual(none);
    // A same-name remake or spin-off from another year.
    const remake = { title: "福尔摩斯：基本演绎法", year: 2024, episodes: 24 };
    expect(place(remake, ELEMENTARY, ELEMENTARY_TMDB)).toEqual(none);

    const target = (title: string, episodes: number, airYear: number) =>
      placeTargetCatalogEntryOnTmdb(
        { baseline: "douban", seasons: own(episodes, airYear), title },
        ELEMENTARY_TMDB,
      );
    expect(target("福尔摩斯：基本演绎法 第七季", 13, 2019)).toEqual({
      season: 7,
      rule: "same_year_and_count",
    });
    // The title names no season, or one TMDB doesn't list.
    expect(target("福尔摩斯：基本演绎法", 13, 2019)).toBeNull();
    expect(target("福尔摩斯：基本演绎法 第九季", 13, 2019)).toBeNull();
    // The named season in another year, or with another count.
    expect(target("福尔摩斯：基本演绎法 第七季", 13, 2020)).toBeNull();
    expect(target("福尔摩斯：基本演绎法 第七季", 11, 2019)).toBeNull();
    // 「奇葩说 第六季」: 24 期 on Douban, 27 on TMDB.
    expect(
      placeTargetCatalogEntryOnTmdb(
        { baseline: "douban", seasons: own(24, 2019), title: "奇葩说 第六季" },
        QIPA_TMDB,
      ),
    ).toBeNull();
    // A parent that already lists several seasons is not one entry.
    expect(
      placeTargetCatalogEntryOnTmdb(
        { baseline: "douban", seasons: ELEMENTARY_TMDB, title: "福尔摩斯：基本演绎法 第七季" },
        ELEMENTARY_TMDB,
      ),
    ).toBeNull();
  });

  test("all six Elementary seasons merge onto TMDB S1–S6, the parent's own entry onto S7", async () => {
    const db = await freshDb();
    const [first, ...rest] = ELEMENTARY_ORPHANS;
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, ELEMENTARY, first!);
    const parentDouban = await doubanOf(db, parentId, "30220407");
    // Without TMDB's seasons the entry's season 1 is compared with the parent's, as before.
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_272",
      }),
    ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });

    const orphans = [{ orphanId, orphanDouban }];
    for (const orphan of rest) orphans.push(await addOrphan(db, orphan));
    for (const o of orphans) {
      expect(await merge(db, o.orphanId, parentId, ELEMENTARY.tmdb, ELEMENTARY_TMDB)).toMatchObject(
        { merged: true, sourceMediaId: o.orphanId, targetMediaId: parentId },
      );
    }
    expect(await seasonsOf(db, parentId)).toEqual(ELEMENTARY_TMDB);
    expect(await segmentsOf(db, parentDouban)).toEqual([
      {
        season: 7,
        episode_start: 1,
        episode_end: 13,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      },
    ]);
    for (const [i, o] of orphans.entries()) {
      expect(await mergedInto(db, o.orphanId)).toBe(parentId);
      expect(await segmentsOf(db, o.orphanDouban)).toEqual([
        {
          season: i + 1,
          episode_start: 1,
          episode_end: ELEMENTARY_TMDB[i]!.episodeCount,
          target_episode_start: 1,
          baseline: "douban",
          non_linear: false,
          needs_review: false,
        },
      ]);
    }
  });

  // #325: the later season holds the series' TMDB ID, and both seasons share one year and count,
  // as TMDB's S1 and S2 do: the first season used to land on the parent's own S1 and conflict.
  test.each([
    {
      parent: {
        title: "翘胡子猫爸 第二季",
        year: 2023,
        seasons: own(30, 2023),
        tmdb: "tv:259616",
        douban: [{ id: "37070669", season: 1, episodeEnd: 30 }],
      },
      orphan: { title: "翘胡子猫爸 第一季", year: 2023, douban: "37070668", episodes: 30 },
    },
    {
      parent: {
        title: "半妖倾城2",
        year: 2016,
        seasons: own(20, 2016),
        tmdb: "tv:80116",
        douban: [{ id: "26899028", season: 1, episodeEnd: 20 }],
      },
      orphan: { title: "半妖倾城", year: 2016, douban: "26680434", episodes: 20 },
    },
  ])(
    "$orphan.title merges onto TMDB S1, the parent's own entry onto S2 (#325)",
    async ({ parent, orphan }) => {
      const db = await freshDb();
      const tmdbSeasons = [1, 2].map((season) => ({ ...parent.seasons[0]!, season }));
      const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, parent, orphan);
      const parentDouban = await doubanOf(db, parentId, parent.douban[0]!.id);

      expect(await merge(db, orphanId, parentId, parent.tmdb, tmdbSeasons)).toMatchObject({
        merged: true,
        sourceMediaId: orphanId,
        targetMediaId: parentId,
      });
      expect(await seasonsOf(db, parentId)).toEqual(tmdbSeasons);
      const whole = (season: number) => ({
        season,
        episode_start: 1,
        episode_end: orphan.episodes,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      });
      expect(await segmentsOf(db, parentDouban)).toEqual([whole(2)]);
      expect(await segmentsOf(db, orphanDouban)).toEqual([whole(1)]);
    },
  );

  test("both entries of one TMDB season, or a season TMDB doesn't confirm, still conflict (#325)", async () => {
    const sameYear = [1, 2].map((season) => ({ season, episodeCount: 20, airYear: 2016 }));
    for (const [parentTitle, orphanTitle, tmdbSeasons, blockReason] of [
      // The orphan is the same season as the parent's own entry.
      ["半妖倾城 第二季", "半妖倾城 第二季", sameYear, "conflicting_catalog_association:douban"],
      // The parent's title names no season: its own S1 stays where the orphan lands too.
      ["半妖倾城", "半妖倾城", sameYear, "conflicting_catalog_association:douban"],
      // The season the parent's title names aired in another year on TMDB.
      [
        "半妖倾城 第二季",
        "半妖倾城",
        [sameYear[0]!, { season: 2, episodeCount: 20, airYear: 2017 }],
        "conflicting_catalog_association:douban",
      ],
    ] as const) {
      const db = await freshDb();
      const { parentId, orphanId } = await seedDoubanParent(
        db,
        {
          title: parentTitle,
          year: 2016,
          seasons: own(20, 2016),
          tmdb: "tv:80116",
          douban: [{ id: "26899028", season: 1, episodeEnd: 20 }],
        },
        { title: orphanTitle, year: 2016, douban: "26680434", episodes: 20 },
      );
      expect(await merge(db, orphanId, parentId, "tv:80116", [...tmdbSeasons])).toMatchObject({
        merged: false,
        blockReason,
      });
      expect(await mergedInto(db, orphanId)).toBeNull();
    }
  });

  test("convergence merges 奇葩说 第四季 onto TMDB S4, not the parent's own S1 of 2018", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, QIPA, QIPA_S4);
    const parentDouban = await doubanOf(db, parentId, "30228909");
    // Without TMDB's seasons the same 24 期 of another year is not the parent's season 1.
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_272",
      }),
    ).toMatchObject({ merged: false, blockReason: "season_air_year_mismatch" });

    // A pending request on the parent speaks in its own season 1: it moves to S5 with the entry.
    const submitter = await ensureReviewAgentUser(db);
    const request = await insertChangeRequest(db, {
      mediaId: parentId,
      submitterUserId: submitter,
      status: "pending_evidence",
      namespace: "tencent",
      nativeId: "mzc00200qipa5",
      targetExternalKey: "douban:30228909",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 24, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });

    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphanId,
        status: "open",
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: QIPA.tmdb,
          otherMediaId: parentId,
          matchedBy: { identityChain: "title" },
          autoMergeBlockedReason: "conflicting_catalog_association:douban",
          autoMergeCheckedAt: "2026-12-02T04:50:42.000Z",
        }),
      })
      .execute();
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-03T00:00:00Z"),
      tmdbGateway: {
        findByImdbId: unexpected,
        async fetchMediaSnapshotAndExternalIds() {
          return {
            type: "tv",
            snapshot: {
              type: "tv",
              title: "奇葩说",
              originalTitle: "奇葩说",
              year: 2014,
              seasons: QIPA_TMDB,
            },
            externalIds: { tmdb: QIPA.tmdb, imdb: null, tvdb: null, trakt: null },
          };
        },
        fetchChanges: unexpected,
        search: unexpected,
        searchTrakt: unexpected,
        lookupTrakt: unexpected,
        fetchSeasonEpisodes: unexpected,
        fetchEpisodeImdbId: unexpected,
      },
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await seasonsOf(db, parentId)).toEqual(QIPA_TMDB);
    expect(await segmentsOf(db, parentDouban)).toMatchObject([
      { season: 5, episode_start: 1, episode_end: 24, baseline: "douban" },
    ]);
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([
      { season: 4, episode_start: 1, episode_end: 24, baseline: "douban" },
    ]);
    const after = await readChangeRequest(db, request);
    expect(after.segments).toMatchObject([{ season: 5, baseline: "douban", episodeEnd: 24 }]);
    expect(after.evidence).toMatchObject({ mediaMerge: { seasonReassigned: true, season: 5 } });
  });

  const unconfirmTmdb = async (db: Db, parentId: string) => {
    await db
      .updateTable("associations")
      .set({ status: "seed_unconfirmed" })
      .where("media_id", "=", parentId)
      .where("namespace", "=", "tmdb")
      .execute();
  };
  test.each([
    [
      "the parent's TMDB ID unconfirmed",
      QIPA,
      QIPA_TMDB,
      QIPA.tmdb,
      QIPA_S4,
      "season_air_year_mismatch",
      unconfirmTmdb,
    ],
    // 「奇葩说 第六季」 lists 24 期; TMDB's season 6 has 27: the parent's own entry places nowhere.
    [
      "a parent whose own season TMDB doesn't confirm",
      { ...QIPA, title: "奇葩说 第六季", year: 2019, seasons: own(24, 2019) },
      QIPA_TMDB,
      QIPA.tmdb,
      QIPA_S1,
      "season_episode_count_mismatch",
      null,
    ],
    [
      "a sibling whose year and count fit no TMDB season",
      ELEMENTARY,
      ELEMENTARY_TMDB,
      ELEMENTARY.tmdb,
      { title: "福尔摩斯：基本演绎法 第八季", year: 2020, douban: "1000", episodes: 10 },
      "season_episode_count_mismatch",
      null,
    ],
    [
      "a same-name remake a year later with the same count",
      ELEMENTARY,
      ELEMENTARY_TMDB,
      ELEMENTARY.tmdb,
      { title: "福尔摩斯：基本演绎法", year: 2020, douban: "1000", episodes: 13 },
      "season_air_year_mismatch",
      null,
    ],
    [
      "TMDB's seasons of a series the parent doesn't hold",
      ELEMENTARY,
      ELEMENTARY_TMDB,
      "tv:99999",
      ELEMENTARY_ORPHANS[0]!,
      "season_episode_count_mismatch",
      null,
    ],
  ] as const)(
    "an entry stays apart with %s",
    async (_, parent, tmdbSeasons, structureId, orphan, reason, prep) => {
      const db = await freshDb();
      const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
        db,
        { ...parent, seasons: [...parent.seasons], douban: [...parent.douban] },
        orphan,
      );
      await prep?.(db, parentId);
      expect(await merge(db, orphanId, parentId, structureId, [...tmdbSeasons])).toMatchObject({
        merged: false,
        blockReason: reason,
      });
      expect(await mergedInto(db, orphanId)).toBeNull();
      expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
      expect(await seasonsOf(db, parentId)).toEqual(parent.seasons);
      const parentDouban = await doubanOf(db, parentId, parent.douban[0]!.id);
      expect(await segmentsOf(db, parentDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
    },
  );

  // #279: Douban counts 《地球超新鲜》 in 期, TMDB in 上/下 parts, so each season has twice the
  // episodes on TMDB. The parent is the second season's entry and holds the whole series' TMDB ID.
  describe("counted in installments while TMDB lists parts (#279)", () => {
    const whole = (season: number) => ({
      season,
      episode_start: 1,
      episode_end: null,
      target_episode_start: 1,
      baseline: "douban",
      non_linear: true,
      needs_review: false,
    });
    const split = (season: number, entryEpisodes: number) => ({
      season,
      rule: "split_episodes",
      entryEpisodes,
    });

    test("both seasons land whole on TMDB S1 and S2 as split parts; nothing else does", () => {
      const place = (
        orphan: { title: string; year: number; episodes: number },
        tmdb: Season[] | null = EARTH_TMDB,
      ) =>
        placeCatalogEntrySeasonWithTmdb(
          { baseline: "douban", seasons: own(orphan.episodes, orphan.year), title: orphan.title },
          { baseline: "douban", seasons: EARTH.seasons, title: EARTH.title },
          tmdb,
        );
      expect(place(EARTH_S1)).toEqual({
        placement: split(1, 10),
        seasons: EARTH_TMDB,
        targetPlacement: split(2, 10),
      });

      const none = { placement: null, seasons: null, targetPlacement: null };
      expect(place(EARTH_S1, null)).toEqual(none);
      // A same-name remake or spin-off from another year.
      expect(place({ ...EARTH_S1, year: 2027 })).toEqual(none);
      // A count neither equal to TMDB's nor split into it.
      expect(place({ ...EARTH_S1, episodes: 12 })).toEqual(none);
      // Season 0's 178 extras never take a regular season, whatever its count or year.
      expect(
        place({ ...EARTH_S1, year: 2024, episodes: 89 }, [
          { season: 0, episodeCount: 178, airYear: 2024 },
          ...EARTH_TMDB.slice(1),
        ]),
      ).toEqual(none);

      const target = (title: string, episodes: number, airYear: number) =>
        placeTargetCatalogEntryOnTmdb(
          { baseline: "douban", seasons: own(episodes, airYear), title },
          EARTH_TMDB,
        );
      expect(target("地球超新鲜 第二季", 10, 2026)).toEqual(split(2, 10));
      expect(target("地球超新鲜 第二季", 20, 2026)).toEqual({
        season: 2,
        rule: "same_year_and_count",
      });
      // The named season in another year, with a count neither equal nor split, or not named.
      expect(target("地球超新鲜 第二季", 10, 2025)).toBeNull();
      expect(target("地球超新鲜 第二季", 12, 2026)).toBeNull();
      expect(target("地球超新鲜", 10, 2026)).toBeNull();
    });

    test("an entry naming no season takes the year's only regular season at a multiple of its count", () => {
      const place = (title: string, episodes: number, airYear: number, seasons: Season[]) =>
        placeCatalogEntrySeason(
          { baseline: "douban", seasons: own(episodes, airYear), title },
          { baseline: "douban", seasons },
        );
      expect(place("地球超新鲜", 10, 2025, EARTH_TMDB)).toEqual(split(1, 10));
      expect(place("地球超新鲜", 10, 2026, EARTH_TMDB)).toEqual(split(2, 10));
      // Two same-year regular seasons the count can't tell apart.
      expect(
        place("某节目", 10, 2025, [
          { season: 1, episodeCount: 20, airYear: 2025 },
          { season: 2, episodeCount: 30, airYear: 2025 },
        ]),
      ).toBeNull();
      // About twice but no multiple: TMDB may have folded cours together (「咒术回战」 24 → 47).
      expect(place("地球超新鲜", 10, 2025, [{ season: 1, episodeCount: 21, airYear: 2025 }])).toBe(
        null,
      );
      // A title naming another season, or one naming that season with about twice the count.
      expect(place("地球超新鲜 第三季", 10, 2025, EARTH_TMDB)).toBeNull();
      expect(
        place("地球超新鲜 第一季", 10, 2025, [{ season: 1, episodeCount: 21, airYear: 2025 }]),
      ).toEqual(split(1, 10));
    });

    async function seedEarth(db: Db, orphan = EARTH_S1) {
      const seeded = await seedDoubanParent(db, EARTH, orphan);
      // The first season's Tencent collection: 19 of its 20 parts, non-linear.
      const variant = await db
        .insertInto("variants")
        .values({ media_id: seeded.orphanId, platform: "tencent", description: "原声" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const tencent = await db
        .insertInto("associations")
        .values({
          media_id: seeded.orphanId,
          namespace: "tencent",
          native_id: "mzc002003s7kptv",
          variant_id: variant.id,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: tencent.id,
          season: 1,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: "douban",
          non_linear: true,
        })
        .execute();
      return { ...seeded, tencent: tencent.id };
    }

    test("地球超新鲜 merges into 地球超新鲜 第二季: S1 and S2 of TMDB, both split parts", async () => {
      const db = await freshDb();
      const { parentId, orphanId, orphanDouban, tencent } = await seedEarth(db);
      const parentDouban = await doubanOf(db, parentId, "37815373");
      // Without TMDB's seasons both entries are a season 1 of 10, of different years.
      expect(
        await verifyAndAutoMergeDuplicateMedia(db, {
          mediaIdA: orphanId,
          mediaIdB: parentId,
          actorUserId: null,
          reason: "test_279",
        }),
      ).toMatchObject({ merged: false });

      expect(await merge(db, orphanId, parentId, EARTH.tmdb, EARTH_TMDB)).toMatchObject({
        merged: true,
        sourceMediaId: orphanId,
        targetMediaId: parentId,
      });
      expect(await mergedInto(db, orphanId)).toBe(parentId);
      expect(await seasonsOf(db, parentId)).toEqual(EARTH_TMDB);
      expect(await segmentsOf(db, parentDouban)).toEqual([whole(2)]);
      expect(await segmentsOf(db, orphanDouban)).toEqual([whole(1)]);
      const moved = await db
        .selectFrom("associations")
        .select("media_id")
        .where("id", "=", tencent)
        .executeTakeFirstOrThrow();
      expect(moved.media_id).toBe(parentId);
      expect(await segmentsOf(db, tencent)).toEqual([whole(1)]);
    });

    test.each([
      ["the parent's TMDB ID unconfirmed", EARTH_S1, EARTH_TMDB, EARTH.tmdb, unconfirmTmdb],
      [
        "TMDB's seasons of a series the parent doesn't hold",
        EARTH_S1,
        EARTH_TMDB,
        "tv:99999",
        null,
      ],
      [
        "a same-name remake from another year",
        { ...EARTH_S1, year: 2027 },
        EARTH_TMDB,
        EARTH.tmdb,
        null,
      ],
      [
        "a count neither equal nor split",
        { ...EARTH_S1, episodes: 12 },
        EARTH_TMDB,
        EARTH.tmdb,
        null,
      ],
      [
        "only season 0 in the entry's year",
        { ...EARTH_S1, year: 2024, episodes: 89 },
        [{ season: 0, episodeCount: 178, airYear: 2024 }, ...EARTH_TMDB.slice(1)],
        EARTH.tmdb,
        null,
      ],
    ] as const)(
      "an entry stays apart with %s",
      async (_, orphan, tmdbSeasons, structureId, prep) => {
        const db = await freshDb();
        const { parentId, orphanId, orphanDouban } = await seedEarth(db, orphan);
        await prep?.(db, parentId);
        expect(await merge(db, orphanId, parentId, structureId, [...tmdbSeasons])).toMatchObject({
          merged: false,
        });
        expect(await mergedInto(db, orphanId)).toBeNull();
        expect(await segmentsOf(db, orphanDouban)).toMatchObject([
          { season: 1, baseline: "douban" },
        ]);
        expect(await seasonsOf(db, parentId)).toEqual(EARTH.seasons);
        const parentDouban = await doubanOf(db, parentId, "37815373");
        expect(await segmentsOf(db, parentDouban)).toMatchObject([
          { season: 1, baseline: "douban" },
        ]);
      },
    );
  });
});

// #291: Douban per-season entries the merge left apart from their parents after #272 and #279.
// 「万物生灵」 tv:108255 (All Creatures Great & Small): TMDB counts each season's Christmas special
// into the regular season, 7 集, where Douban lists 6 and the special as an entry of its own.
const WANWU: Sample = {
  name: "万物生灵",
  parent: {
    title: "万物生灵",
    year: 2020,
    tmdb: "tv:108255",
    seasons: [
      { season: 0, episodeCount: 4, airYear: 2020 },
      ...[2020, 2021, 2022, 2023, 2024].map((airYear, i) => ({
        season: i + 1,
        episodeCount: 7,
        airYear,
      })),
    ],
  },
  parentDouban: [{ id: "34908326", season: 1, episodeEnd: 7 }],
  orphan: { title: "万物生灵 第二季", year: 2021, douban: "35274831", episodes: 6 },
};
const WANWU_ORPHANS = [
  { title: "万物生灵 第二季", year: 2021, douban: "35274831", season: 2 },
  { title: "万物生灵 第三季", year: 2022, douban: "35663199", season: 3 },
  { title: "万物生灵 第四季", year: 2023, douban: "35729990", season: 4 },
  { title: "万物生灵 第五季", year: 2024, douban: "36731231", season: 5 },
];
// 「我是歌手」 tv:107467: S2 (2014) has 14 episodes on TMDB, the last 歌王之战; Douban lists 13.
// Counts other than S2's are illustrative.
const SINGER: Sample = {
  name: "我是歌手 第二季",
  parent: {
    title: "我是歌手",
    year: 2013,
    tmdb: "tv:107467",
    seasons: [
      { season: 1, episodeCount: 14, airYear: 2013 },
      { season: 2, episodeCount: 14, airYear: 2014 },
      { season: 3, episodeCount: 14, airYear: 2015 },
      { season: 4, episodeCount: 14, airYear: 2016 },
    ],
  },
  parentDouban: [{ id: "24745500", season: 1, episodeEnd: null }],
  orphan: { title: "我是歌手 第二季", year: 2014, douban: "25804684", episodes: 13 },
};
// 「快乐的大人」 tv:229572: the parent is the 2023 entry, 10 期 on Douban, 12 on TMDB.
const HAPPY_TMDB: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2023 },
  { season: 2, episodeCount: 10, airYear: 2025 },
];
const HAPPY: DoubanParent = {
  title: "快乐的大人",
  year: 2023,
  seasons: [{ season: 1, episodeCount: 10, airYear: 2023 }],
  tmdb: "tv:229572",
  douban: [{ id: "36321010", season: 1, episodeEnd: 10 }],
};
const HAPPY_S2 = { title: "快乐的大人 第二季", year: 2025, douban: "36977962", episodes: 10 };
// The same, with the parent's own season longer than TMDB's: no season still airing takes an entry.
const HAPPY_LONGER: DoubanParent = {
  ...HAPPY,
  seasons: [{ season: 1, episodeCount: 14, airYear: 2023 }],
};
// 「猜猜我有多爱你」 tv:46410: the parent is the second season's entry, 26 on Douban, 27 on TMDB.
const NUTBROWN_TMDB: Season[] = [
  { season: 1, episodeCount: 52, airYear: 2012 },
  { season: 2, episodeCount: 27, airYear: 2015 },
];
const NUTBROWN: DoubanParent = {
  title: "猜猜我有多爱你 第二季",
  year: 2015,
  seasons: [{ season: 1, episodeCount: 26, airYear: 2015 }],
  tmdb: "tv:46410",
  douban: [{ id: "26685426", season: 1, episodeEnd: null }],
};
const NUTBROWN_S1 = {
  title: "猜猜我有多爱你 第一季",
  year: 2012,
  douban: "35138333",
  episodes: 52,
};
// 「种地吧」 tv:219934: the parent is the 2023 entry, 50 期 on Douban, 91 on TMDB; season 3 lists
// 种地吧3's 40 期 as 80 上/下 parts. Season 2's count is illustrative.
const FARM_TMDB: Season[] = [
  { season: 1, episodeCount: 91, airYear: 2023 },
  { season: 2, episodeCount: 72, airYear: 2024 },
  { season: 3, episodeCount: 80, airYear: 2025 },
];
const FARM: DoubanParent = {
  title: "种地吧",
  year: 2023,
  seasons: [{ season: 1, episodeCount: 50, airYear: 2023 }],
  tmdb: "tv:219934",
  douban: [{ id: "36208094", season: 1, episodeEnd: 50 }],
};
const FARM_S3 = { title: "种地吧3", year: 2025, douban: "37047873", episodes: 40 };

describe("Douban per-season entries TMDB counts differently from their parent (#291)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }
  const own = (episodes: number, airYear: number): Season[] => [
    { season: 1, episodeCount: episodes, airYear },
  ];
  const trailing = (season: number, entryEpisodes: number) => ({
    season,
    rule: "trailing_extra_episode" as const,
    entryEpisodes,
  });
  const none = { placement: null, seasons: null, targetPlacement: null };

  async function seasonsOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("seasons")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.seasons;
  }
  async function doubanOf(db: Db, mediaId: string, nativeId: string) {
    const row = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "douban")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    return row.id;
  }
  /** A Douban entry's media whose own segment runs open-ended from episode 1. */
  async function addOrphan(
    db: Db,
    orphan: { title: string; year: number; douban: string; episodes: number },
  ) {
    const media = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: orphan.title,
        original_title: orphan.title,
        year: orphan.year,
        seasons: JSON.stringify(own(orphan.episodes, orphan.year)),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assoc = await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace: "douban",
        native_id: orphan.douban,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: assoc.id,
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    return { orphanId: media.id, orphanDouban: assoc.id };
  }
  const merge = (
    db: Db,
    orphanId: string,
    parentId: string,
    tmdb?: { nativeId: string; seasons: readonly Season[] },
  ) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_291",
      ...(tmdb
        ? { targetTmdbSeasons: { nativeId: tmdb.nativeId, seasons: [...tmdb.seasons] } }
        : {}),
    });
  const segment = (
    season: number,
    episodeEnd: number | null,
    baseline: "douban" | "tmdb",
    nonLinear = false,
  ) => ({
    season,
    episode_start: 1,
    episode_end: episodeEnd,
    target_episode_start: 1,
    baseline,
    non_linear: nonLinear,
    needs_review: false,
  });

  test("an entry its title names takes that season's E1–E(N) when TMDB counts one episode more", () => {
    const place = (title: string, episodes: number, airYear: number, seasons: Season[]) =>
      placeCatalogEntrySeason(
        { baseline: "douban", seasons: own(episodes, airYear), title },
        { baseline: "tmdb", seasons },
      );
    for (const o of WANWU_ORPHANS)
      expect(place(o.title, 6, o.year, WANWU.parent.seasons)).toEqual(trailing(o.season, 6));
    expect(place("我是歌手 第二季", 13, 2014, SINGER.parent.seasons)).toEqual(trailing(2, 13));

    // A title naming no season: two same-year seasons, or one, can't be told apart by count alone.
    expect(place("万物生灵", 6, 2021, WANWU.parent.seasons)).toBeNull();
    expect(
      place("某剧", 6, 2021, [
        { season: 1, episodeCount: 7, airYear: 2021 },
        { season: 2, episodeCount: 7, airYear: 2021 },
      ]),
    ).toBeNull();
    // The named season in another year: the 1978 BBC series, or a title naming the wrong season.
    expect(place("万物生灵 第二季", 6, 1978, WANWU.parent.seasons)).toBeNull();
    expect(place("万物生灵 第三季", 6, 2021, WANWU.parent.seasons)).toBeNull();
    // Two episodes more is no trailing special, and no split into parts either.
    expect(place("万物生灵 第二季", 5, 2021, WANWU.parent.seasons)).toBeNull();
    // Season 0 never takes a regular season's entry, whatever its count.
    expect(
      place("万物生灵 第二季", 6, 2021, [
        { season: 0, episodeCount: 7, airYear: 2021 },
        { season: 1, episodeCount: 7, airYear: 2020 },
      ]),
    ).toBeNull();
    // Too few episodes for one more to say anything.
    expect(
      place("某剧 第二季", 2, 2021, [{ season: 2, episodeCount: 3, airYear: 2021 }]),
    ).toBeNull();

    // The parent's own entry moves onto the season its title names just the same.
    expect(
      placeTargetCatalogEntryOnTmdb(
        { baseline: "douban", seasons: NUTBROWN.seasons, title: NUTBROWN.title },
        NUTBROWN_TMDB,
      ),
    ).toEqual(trailing(2, 26));

    // The entry's open end stops before the extra episode.
    expect(
      rebaseCatalogEntrySegments(
        [
          {
            season: 1,
            baseline: "douban" as const,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
          },
        ],
        "douban",
        trailing(2, 6),
        "tmdb",
      ),
    ).toEqual([
      { season: 2, baseline: "tmdb", episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1 },
    ]);
  });

  test("TMDB's seasons place a sibling even when the parent's own season disagrees with TMDB", () => {
    const place = (
      orphan: { title: string; year: number; episodes: number },
      parent: { title: string; seasons: Season[] },
      tmdb: Season[] | null,
    ) =>
      placeCatalogEntrySeasonWithTmdb(
        { baseline: "douban", seasons: own(orphan.episodes, orphan.year), title: orphan.title },
        { baseline: "douban", seasons: parent.seasons, title: parent.title },
        tmdb,
      );
    // The parent keeps its own season 1 (10 期, where TMDB has 12) and gains TMDB's season 2.
    expect(place(HAPPY_S2, HAPPY, HAPPY_TMDB)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: [...HAPPY.seasons, HAPPY_TMDB[1]],
      targetPlacement: null,
    });
    // 40 期 in 80 上/下 parts: the year's only regular season, at a multiple of its count.
    expect(place(FARM_S3, FARM, FARM_TMDB)).toEqual({
      placement: { season: 3, rule: "split_episodes", entryEpisodes: 40 },
      seasons: [...FARM.seasons, ...FARM_TMDB.slice(1)],
      targetPlacement: null,
    });
    // The parent's own entry moves to the season its title names, one episode short of TMDB's.
    expect(place(NUTBROWN_S1, NUTBROWN, NUTBROWN_TMDB)).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: NUTBROWN_TMDB,
      targetPlacement: trailing(2, 26),
    });

    expect(place(HAPPY_S2, HAPPY, null)).toEqual(none);
    // A sibling fitting TMDB's count of the season the parent lists is not that season.
    expect(
      place({ title: "快乐的大人", year: 2023, episodes: 12 }, HAPPY_LONGER, HAPPY_TMDB),
    ).toEqual(none);
    // A same-name show from another year.
    expect(place({ ...HAPPY_S2, year: 2027 }, HAPPY, HAPPY_TMDB)).toEqual(none);
    // A count that is neither TMDB's nor split into it.
    expect(place({ ...HAPPY_S2, episodes: 13 }, HAPPY, HAPPY_TMDB)).toEqual(none);
    // Beside a parent TMDB contradicts, one episode more is not enough: its year and count only.
    expect(
      place(HAPPY_S2, HAPPY, [HAPPY_TMDB[0]!, { season: 2, episodeCount: 11, airYear: 2025 }]),
    ).toEqual(none);
    // A parent naming a season it doesn't list, which TMDB doesn't confirm, takes nothing.
    expect(
      place(HAPPY_S2, { ...HAPPY, title: "快乐的大人 第三季" }, [
        ...HAPPY_TMDB,
        { season: 3, episodeCount: 14, airYear: 2023 },
      ]),
    ).toEqual(none);
    // Two same-year regular seasons the count can't tell apart, and a title naming no season.
    const twins: Season[] = [...HAPPY_TMDB, { season: 3, episodeCount: 10, airYear: 2025 }];
    expect(place({ ...HAPPY_S2, title: HAPPY.title }, HAPPY, twins)).toEqual(none);
    // #448: the season the title names picks one of them.
    expect(place(HAPPY_S2, HAPPY, twins)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: [...HAPPY.seasons, ...twins.slice(1)],
      targetPlacement: null,
    });
  });

  test("all four 万物生灵 seasons merge onto TMDB S2–S5, short of each Christmas special", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seed(db, WANWU);
    await db
      .updateTable("segments")
      .set({ episode_end: null })
      .where("association_id", "=", orphanDouban)
      .execute();
    const orphans = [{ orphanId, orphanDouban }];
    for (const o of WANWU_ORPHANS.slice(1))
      orphans.push(await addOrphan(db, { ...o, episodes: 6 }));
    for (const o of orphans)
      expect(await merge(db, o.orphanId, parentId)).toMatchObject({
        merged: true,
        sourceMediaId: o.orphanId,
        targetMediaId: parentId,
      });
    for (const [i, o] of orphans.entries()) {
      expect(await mergedInto(db, o.orphanId)).toBe(parentId);
      expect(await segmentsOf(db, o.orphanDouban)).toEqual([segment(i + 2, 6, "tmdb")]);
    }
    expect(await seasonsOf(db, parentId)).toEqual(WANWU.parent.seasons);
  });

  test("我是歌手 第二季 merges onto TMDB S2 beside the parent's Douban season 1", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seed(db, SINGER);
    expect(await merge(db, orphanId, parentId)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await segmentsOf(db, orphanDouban)).toEqual([segment(2, 13, "tmdb")]);
    const parentDouban = await doubanOf(db, parentId, "24745500");
    expect(await segmentsOf(db, parentDouban)).toEqual([segment(1, null, "tmdb")]);
  });

  test("快乐的大人 第二季 merges onto TMDB S2; the parent's own season 1 stays as it is", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, HAPPY, HAPPY_S2);
    const parentDouban = await doubanOf(db, parentId, "36321010");
    expect(
      await merge(db, orphanId, parentId, { nativeId: HAPPY.tmdb, seasons: HAPPY_TMDB }),
    ).toMatchObject({ merged: true, sourceMediaId: orphanId, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toEqual([segment(2, 10, "douban")]);
    expect(await segmentsOf(db, parentDouban)).toEqual([segment(1, 10, "douban")]);
    expect(await seasonsOf(db, parentId)).toEqual([...HAPPY.seasons, HAPPY_TMDB[1]]);
  });

  test("猜猜我有多爱你 第一季 merges onto TMDB S1; the parent's own entry moves to S2, short of E27", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, NUTBROWN, NUTBROWN_S1);
    const parentDouban = await doubanOf(db, parentId, "26685426");
    expect(
      await merge(db, orphanId, parentId, { nativeId: NUTBROWN.tmdb, seasons: NUTBROWN_TMDB }),
    ).toMatchObject({ merged: true, sourceMediaId: orphanId, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toEqual([segment(1, 52, "douban")]);
    expect(await segmentsOf(db, parentDouban)).toEqual([segment(2, 26, "douban")]);
    expect(await seasonsOf(db, parentId)).toEqual(NUTBROWN_TMDB);
  });

  test("种地吧3 covers TMDB's split S3 whole; the parent's own season 1 stays as it is", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, FARM, FARM_S3);
    const parentDouban = await doubanOf(db, parentId, "36208094");
    expect(
      await merge(db, orphanId, parentId, { nativeId: FARM.tmdb, seasons: FARM_TMDB }),
    ).toMatchObject({ merged: true, sourceMediaId: orphanId, targetMediaId: parentId });
    expect(await segmentsOf(db, orphanDouban)).toEqual([segment(3, null, "douban", true)]);
    expect(await segmentsOf(db, parentDouban)).toEqual([segment(1, 50, "douban")]);
    expect(await seasonsOf(db, parentId)).toEqual([...FARM.seasons, ...FARM_TMDB.slice(1)]);
  });

  test("convergence retries the open alert of 快乐的大人 第二季 and merges it", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, HAPPY, HAPPY_S2);
    const alert = await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphanId,
        status: "open" as const,
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: HAPPY.tmdb,
          otherMediaId: parentId,
          matchedBy: { identityChain: "title" },
          autoMergeBlockedReason: "conflicting_catalog_association:douban",
          autoMergeCheckedAt: "2026-12-03T11:36:00.000Z",
          autoMergeAttempts: 4,
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    const gateway: TmdbGateway = {
      findByImdbId: unexpected,
      async fetchMediaSnapshotAndExternalIds() {
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: HAPPY.title,
            originalTitle: HAPPY.title,
            year: HAPPY.year,
            seasons: HAPPY_TMDB,
          },
          externalIds: { tmdb: HAPPY.tmdb, imdb: null, tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
    // Not due yet: a check after four attempts waits 24 hours.
    expect(
      await convergeDuplicateMedia(db, {
        now: new Date("2026-12-04T10:00:00Z"),
        tmdbGateway: gateway,
      }),
    ).toMatchObject({ mergedCount: 0 });
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-04T12:00:00Z"),
      tmdbGateway: gateway,
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await segmentsOf(db, orphanDouban)).toEqual([segment(2, 10, "douban")]);
    const row = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });

  test.each([
    ["a same-name show of another year", HAPPY, HAPPY_TMDB, { ...HAPPY_S2, year: 2027 }],
    ["a count two short of TMDB's", HAPPY, HAPPY_TMDB, { ...HAPPY_S2, episodes: 8 }],
    [
      "TMDB's count of the parent's own season",
      HAPPY_LONGER,
      HAPPY_TMDB,
      { title: "快乐的大人", year: 2023, douban: "1000", episodes: 12 },
    ],
    [
      "two same-year seasons the count can't tell apart and a title naming no season",
      HAPPY,
      [...HAPPY_TMDB, { season: 3, episodeCount: 10, airYear: 2025 }],
      { ...HAPPY_S2, title: HAPPY.title },
    ],
    [
      "only season 0 in the entry's year and count",
      HAPPY,
      [{ season: 0, episodeCount: 10, airYear: 2025 }, HAPPY_TMDB[0]!],
      HAPPY_S2,
    ],
  ] as const)("an entry stays apart with %s", async (_, parent, tmdbSeasons, orphan) => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, parent, orphan);
    expect(
      await merge(db, orphanId, parentId, { nativeId: parent.tmdb, seasons: tmdbSeasons }),
    ).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await seasonsOf(db, parentId)).toEqual(parent.seasons);
  });
});

// #338: 「脱口秀和Ta的朋友们」 tv:261471. Tencent splits each 期 into 上/中/下, two or three parts, so
// TMDB counts 2–3 times Douban's 期: 10 → 21, 12 → 26, 10 → 22. The parent is the third season's
// Douban entry, holding the series' TMDB ID; the first season's Douban title names no season.
const TALK_TMDB: Season[] = [
  { season: 1, episodeCount: 21, airYear: 2024 },
  { season: 2, episodeCount: 26, airYear: 2025 },
  { season: 3, episodeCount: 22, airYear: 2026 },
];
const TALK: DoubanParent = {
  title: "脱口秀和Ta的朋友们 第三季",
  year: 2026,
  seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
  tmdb: "tv:261471",
  imdb: "tt33242190",
  douban: [{ id: "37817070", season: 1, episodeEnd: 10 }],
};
const TALK_S2 = {
  title: "脱口秀和Ta的朋友们 第二季",
  year: 2025,
  douban: "37296943",
  episodes: 12,
};
const TALK_S1 = { title: "脱口秀和Ta的朋友们", year: 2024, douban: "36742889", episodes: 10 };

describe("variety seasons TMDB splits into two or three parts per 期 (#338)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }
  const whole = (season: number) => ({
    season,
    episode_start: 1,
    episode_end: null,
    target_episode_start: 1,
    baseline: "douban",
    non_linear: true,
    needs_review: false,
  });

  async function addOrphan(
    db: Db,
    orphan: { title: string; year: number; douban: string; episodes: number },
  ) {
    const media = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: orphan.title,
        original_title: orphan.title,
        year: orphan.year,
        seasons: JSON.stringify([
          { season: 1, episodeCount: orphan.episodes, airYear: orphan.year },
        ]),
        created_at: new Date("2026-12-01T07:53:00Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assoc = await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace: "douban",
        native_id: orphan.douban,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: assoc.id,
        season: 1,
        episode_start: 1,
        episode_end: orphan.episodes,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    return { orphanId: media.id, orphanDouban: assoc.id };
  }

  async function seedTalk(db: Db) {
    const s2 = await seedDoubanParent(db, TALK, TALK_S2);
    const s1 = await addOrphan(db, TALK_S1);
    const parentDouban = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", s2.parentId)
      .where("namespace", "=", "douban")
      .executeTakeFirstOrThrow();
    return {
      parentId: s2.parentId,
      parentDouban: parentDouban.id,
      s2: { orphanId: s2.orphanId, orphanDouban: s2.orphanDouban },
      s1,
    };
  }

  async function seasonsOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("seasons")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.seasons;
  }

  const merge = (db: Db, orphanId: string, parentId: string, seasons: Season[] = TALK_TMDB) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_338",
      targetTmdbSeasons: { nativeId: TALK.tmdb, seasons },
    });

  test.each([
    ["第二季 first", ["s2", "s1"]],
    ["the first season first", ["s1", "s2"]],
  ] as const)("all three seasons merge onto TMDB S1–S3 as split parts, %s", async (_, order) => {
    const db = await freshDb();
    const seeded = await seedTalk(db);
    for (const key of order)
      expect(await merge(db, seeded[key].orphanId, seeded.parentId)).toMatchObject({
        merged: true,
        sourceMediaId: seeded[key].orphanId,
        targetMediaId: seeded.parentId,
      });
    expect(await mergedInto(db, seeded.s1.orphanId)).toBe(seeded.parentId);
    expect(await mergedInto(db, seeded.s2.orphanId)).toBe(seeded.parentId);
    expect(await seasonsOf(db, seeded.parentId)).toEqual(TALK_TMDB);
    expect(await segmentsOf(db, seeded.s1.orphanDouban)).toEqual([whole(1)]);
    expect(await segmentsOf(db, seeded.s2.orphanDouban)).toEqual([whole(2)]);
    expect(await segmentsOf(db, seeded.parentDouban)).toEqual([whole(3)]);
  });

  test("convergence retries both open alerts and merges each season", async () => {
    const db = await freshDb();
    const seeded = await seedTalk(db);
    const alertIds: string[] = [];
    for (const [orphanId, reason] of [
      [seeded.s2.orphanId, "season_episode_count_mismatch"],
      [seeded.s1.orphanId, "conflicting_catalog_association:douban"],
    ] as const) {
      const alert = await db
        .insertInto("review_alerts")
        .values({
          alert_type: "agent_external_id_conflict",
          media_id: orphanId,
          status: "open" as const,
          details: JSON.stringify({
            namespace: "tmdb",
            nativeId: TALK.tmdb,
            otherMediaId: seeded.parentId,
            matchedBy: { identityChain: "title" },
            autoMergeBlockedReason: reason,
            autoMergeCheckedAt: "2026-12-07T02:40:00.000Z",
            autoMergeAttempts: 8,
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      alertIds.push(alert.id);
    }
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    const gateway: TmdbGateway = {
      findByImdbId: unexpected,
      async fetchMediaSnapshotAndExternalIds() {
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: "脱口秀和Ta的朋友们",
            originalTitle: "脱口秀和Ta的朋友们",
            year: 2024,
            seasons: TALK_TMDB,
          },
          externalIds: { tmdb: TALK.tmdb, imdb: TALK.imdb ?? null, tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
    await convergeDuplicateMedia(db, {
      now: new Date("2026-12-08T12:00:00Z"),
      tmdbGateway: gateway,
    });
    expect(await mergedInto(db, seeded.s1.orphanId)).toBe(seeded.parentId);
    expect(await mergedInto(db, seeded.s2.orphanId)).toBe(seeded.parentId);
    expect(await segmentsOf(db, seeded.s1.orphanDouban)).toEqual([whole(1)]);
    expect(await segmentsOf(db, seeded.s2.orphanDouban)).toEqual([whole(2)]);
    expect(await segmentsOf(db, seeded.parentDouban)).toEqual([whole(3)]);
    const rows = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "in", alertIds)
      .execute();
    expect(rows.map((r) => r.status)).toEqual(["resolved", "resolved"]);
  });

  test("a count short of twice TMDB's, or a season of another year, still stays apart", async () => {
    const db = await freshDb();
    const seeded = await seedTalk(db);
    // TMDB's S1 of 2024 at 18 parts, short of twice the first season's 10 期.
    const short = TALK_TMDB.map((s) => (s.season === 1 ? { ...s, episodeCount: 18 } : s));
    expect(await merge(db, seeded.s1.orphanId, seeded.parentId, short)).toMatchObject({
      merged: false,
    });
    expect(await mergedInto(db, seeded.s1.orphanId)).toBeNull();
    // TMDB's S2 aired in 2024: 第二季 of 2025 is no season it lists.
    const otherYear = TALK_TMDB.map((s) => (s.season === 2 ? { ...s, airYear: 2024 } : s));
    expect(await merge(db, seeded.s2.orphanId, seeded.parentId, otherYear)).toMatchObject({
      merged: false,
    });
    expect(await mergedInto(db, seeded.s2.orphanId)).toBeNull();
    expect(await seasonsOf(db, seeded.parentId)).toEqual(TALK.seasons);
    expect(await segmentsOf(db, seeded.parentDouban)).toMatchObject([
      { season: 1, baseline: "douban" },
    ]);
  });
});

describe("Douban per-season entries named by their subtitle, as TMDB names the season (#347)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  async function freshDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  }
  async function seasonsOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("seasons")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.seasons;
  }
  async function parentDoubanOf(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "douban")
      .executeTakeFirstOrThrow();
    return row.id;
  }
  const whole = (season: number, episodes: number) => ({
    season,
    episode_start: 1,
    episode_end: episodes,
    target_episode_start: 1,
    baseline: "douban",
    non_linear: false,
    needs_review: false,
  });

  // tmdb:tv:72311: S1 「军师联盟」 (2017, 42 集), S2 「虎啸龙吟」 (2017, 44 集).
  const JUNSHI: DoubanParent = {
    title: "大军师司马懿之军师联盟",
    year: 2017,
    seasons: [{ season: 1, episodeCount: 42, airYear: 2017 }],
    tmdb: "tv:72311",
    douban: [{ id: "26365322", season: 1, episodeEnd: 42 }],
  };
  const JUNSHI_TMDB: Season[] = [
    { season: 1, episodeCount: 42, airYear: 2017 },
    { season: 2, episodeCount: 44, airYear: 2017 },
  ];
  const JUNSHI_STRUCTURE = {
    nativeId: "tv:72311",
    seasons: JUNSHI_TMDB,
    seasonNames: { 1: "军师联盟", 2: "虎啸龙吟" },
    titles: ["大军师司马懿之军师联盟"],
  };
  // tmdb:tv:243691: S1 「何百芮的地狱毒白」 (2024, 13), S2 「何百芮的地狱恋曲」 (2026, 12). The parent
  // holding it is the Douban entry of S2, listing itself as season 1.
  const LIANQU: DoubanParent = {
    title: "何百芮的地狱恋曲",
    year: 2026,
    seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
    tmdb: "tv:243691",
    douban: [{ id: "37000001", season: 1, episodeEnd: 12 }],
  };
  const HE_TMDB: Season[] = [
    { season: 1, episodeCount: 13, airYear: 2024 },
    { season: 2, episodeCount: 12, airYear: 2026 },
  ];
  const HE_STRUCTURE = {
    nativeId: "tv:243691",
    seasons: HE_TMDB,
    seasonNames: { 1: "何百芮的地狱毒白", 2: "何百芮的地狱恋曲" },
    titles: ["何百芮的地狱恋曲"],
  };

  // As exploration merges an entry it matched to the series: with the series' TMDB titles for it.
  const merge = (db: Db, orphanId: string, parentId: string, structure: TmdbSeasonStructure) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_347",
      extraTitlesByMediaId: new Map([[orphanId, structure.titles ?? []]]),
      targetTmdbSeasons: structure,
    });

  test("虎啸龙吟 merges onto TMDB S2 beside the parent's 军师联盟 on S1", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, JUNSHI, {
      title: "虎啸龙吟",
      year: 2017,
      douban: "27087788",
      episodes: 44,
    });
    const parentDouban = await parentDoubanOf(db, parentId);
    expect(await merge(db, orphanId, parentId, JUNSHI_STRUCTURE)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await seasonsOf(db, parentId)).toEqual(JUNSHI_TMDB);
    expect(await segmentsOf(db, parentDouban)).toEqual([whole(1, 42)]);
    expect(await segmentsOf(db, orphanDouban)).toEqual([whole(2, 44)]);
  });

  test("何百芮的地狱毒白 merges onto TMDB S1; the parent's own 地狱恋曲 moves to S2", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(db, LIANQU, {
      title: "何百芮的地狱毒白",
      year: 2024,
      douban: "36281692",
      episodes: 13,
    });
    const parentDouban = await parentDoubanOf(db, parentId);
    // Without TMDB's season names the parent's title names no season, as before.
    expect(
      await merge(db, orphanId, parentId, { ...HE_STRUCTURE, seasonNames: undefined }),
    ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });
    expect(await merge(db, orphanId, parentId, HE_STRUCTURE)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await seasonsOf(db, parentId)).toEqual(HE_TMDB);
    expect(await segmentsOf(db, parentDouban)).toEqual([whole(2, 12)]);
    expect(await segmentsOf(db, orphanDouban)).toEqual([whole(1, 13)]);
  });

  test.each([
    ["a remake of another year", JUNSHI, JUNSHI_STRUCTURE, "虎啸龙吟", 2019, 44],
    ["a film or special of that year", JUNSHI, JUNSHI_STRUCTURE, "虎啸龙吟", 2017, 2],
    ["a title only partly a season's name", JUNSHI, JUNSHI_STRUCTURE, "军师联盟 精华版", 2017, 20],
    [
      "a sequel TMDB lists as a series of its own",
      JUNSHI,
      { ...JUNSHI_STRUCTURE, seasons: [JUNSHI_TMDB[0]!], seasonNames: { 1: "军师联盟" } },
      "虎啸龙吟",
      2017,
      44,
    ],
    [
      "a parent TMDB lists no season of",
      LIANQU,
      { ...HE_STRUCTURE, seasons: [HE_TMDB[0]!], seasonNames: { 1: "何百芮的地狱毒白" } },
      "何百芮的地狱毒白",
      2024,
      13,
    ],
  ] as const)("%s stays apart", async (_, parent, structure, title, year, episodes) => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seedDoubanParent(
      db,
      { ...parent, seasons: [...parent.seasons], douban: [...parent.douban] },
      { title, year, douban: "1000", episodes },
    );
    expect(
      await merge(db, orphanId, parentId, { ...structure, seasons: [...structure.seasons] }),
    ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await seasonsOf(db, parentId)).toEqual(parent.seasons);
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });
});

// #472, #475: an orphan season's title names its season by a bare year, or its parent is named
// after one season. Once the entry is placed on the parent's series, such a year or number is a
// season marker, not part of the title.
describe("Orphan seasons named by a year, or a parent named after a season (#472, #475)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });
  const freshDb = async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    return testDb.writeDb;
  };

  // 「创造营2020」 (Douban 34456006, 10 期, from 2020-05-02) is tv:102964's S3, 19 上/下 parts from
  // that day; the parent holding tv:102964 is 「创造营2019」.
  const CHUANG: Sample = {
    name: "创造营2020",
    parent: {
      title: "创造营2019",
      year: 2018,
      tmdb: "tv:102964",
      seasons: [
        { season: 1, episodeCount: 10, airYear: 2018 },
        { season: 2, episodeCount: 12, airYear: 2019 },
        { season: 3, episodeCount: 19, airYear: 2020 },
        { season: 4, episodeCount: 12, airYear: 2021 },
      ],
    },
    parentDouban: [],
    orphan: { title: "创造营2020", year: 2020, douban: "34456006", episodes: 10 },
  };
  // 「笑有新生2026」 (Douban 39121871, 0 集, from 2026-11-07) is tv:306845's S2 「2026」.
  const XIAOYOU: Sample = {
    name: "笑有新生2026",
    parent: {
      title: "笑有新生",
      year: 2025,
      tmdb: "tv:306845",
      seasons: [
        { season: 1, episodeCount: 10, airYear: 2025 },
        { season: 2, episodeCount: 3, airYear: 2026 },
      ],
    },
    parentDouban: [],
    orphan: { title: "笑有新生2026", year: 2026, douban: "39121871", episodes: 0 },
  };
  // 「忙忙碌碌寻宝藏」 (Douban 36912943, 14 期: 超前企划 2024-07-24, 第1–12期, 收官篇) is tv:259700's
  // S1: 第1期 2024-07-28, 第2–12期 上/下, 收官篇, 24 in all. The parent holding tv:259700 is
  // 「忙忙碌碌寻宝藏2」.
  const MANG: Sample = {
    name: "忙忙碌碌寻宝藏",
    parent: {
      title: "忙忙碌碌寻宝藏2",
      year: 2024,
      tmdb: "tv:259700",
      seasons: [
        { season: 1, episodeCount: 24, airYear: 2024 },
        { season: 2, episodeCount: 12, airYear: 2025 },
      ],
    },
    parentDouban: [],
    orphan: { title: "忙忙碌碌寻宝藏", year: 2024, douban: "36912943", episodes: 14 },
  };
  const premiere = (season: number, premiereDate: string, airDate = premiereDate) => ({
    season,
    firstEpisode: 1,
    premiereDate,
    airDate,
  });
  const merge = (
    db: Db,
    s: Sample,
    ids: { parentId: string; orphanId: string },
    entryPremiere?: ReturnType<typeof premiere> & { leadInDays?: number },
  ) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: ids.orphanId,
      mediaIdB: ids.parentId,
      actorUserId: null,
      reason: "test_472",
      targetTmdbSeasons: {
        nativeId: s.parent.tmdb,
        seasons: s.parent.seasons,
        ...(entryPremiere ? { entryPremieres: { [ids.orphanId]: entryPremiere } } : {}),
      },
    });

  test.each([
    [CHUANG, premiere(3, "2020-05-02"), 3],
    [XIAOYOU, premiere(2, "2026-11-07"), 2],
  ] as const)(
    "%s merges onto the season whose air year its title ends in (#472)",
    async (s, entryPremiere, season) => {
      const db = await freshDb();
      const ids = await seed(db, s);
      expect(await merge(db, s, ids, entryPremiere)).toMatchObject({
        merged: true,
        sourceMediaId: ids.orphanId,
        targetMediaId: ids.parentId,
      });
      expect(await segmentsOf(db, ids.orphanDouban)).toMatchObject([
        { season, episode_start: 1, baseline: "tmdb" },
      ]);
    },
  );

  test("a trailing year that is not the placed season's air year stays in the title (#472)", async () => {
    const db = await freshDb();
    const s = { ...CHUANG, orphan: { ...CHUANG.orphan, title: "创造营2021" } };
    const ids = await seed(db, s);
    expect(await merge(db, s, ids, premiere(3, "2020-05-02"))).toMatchObject({
      merged: false,
      blockReason: "title_mismatch",
    });
    expect(await mergedInto(db, ids.orphanId)).toBeNull();
  });

  test("忙忙碌碌寻宝藏, dated from its preview, merges onto S1 of the parent named after S2 (#475)", async () => {
    const db = await freshDb();
    const ids = await seed(db, MANG);
    expect(
      await merge(db, MANG, ids, { ...premiere(1, "2024-07-24", "2024-07-28"), leadInDays: 4 }),
    ).toMatchObject({ merged: true, sourceMediaId: ids.orphanId, targetMediaId: ids.parentId });
    expect(await segmentsOf(db, ids.orphanDouban)).toEqual([
      {
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "tmdb",
        non_linear: true,
        needs_review: false,
      },
    ]);
  });

  test("an entry no rule places keeps the parent's season number in its title (#475)", async () => {
    const db = await freshDb();
    const ids = await seed(db, MANG);
    const result = await merge(db, MANG, ids);
    expect(result).toMatchObject({ merged: false });
    expect(await mergedInto(db, ids.orphanId)).toBeNull();
  });

  test("a same-name show of another year, or a title naming another season, is still refused (#475)", async () => {
    // The title is the parent's without its 「2」, but the show aired in 2027, after both seasons.
    const later = await freshDb();
    const other = { ...MANG, orphan: { ...MANG.orphan, year: 2027, douban: "1000" } };
    const laterIds = await seed(later, other);
    expect(await merge(later, other, laterIds)).toMatchObject({ merged: false });
    expect(await mergedInto(later, laterIds.orphanId)).toBeNull();
    // Its preview leads into S1, its title says 第二季.
    const named = await freshDb();
    const second = { ...MANG, orphan: { ...MANG.orphan, title: "忙忙碌碌寻宝藏 第二季" } };
    const namedIds = await seed(named, second);
    expect(
      await merge(named, second, namedIds, {
        ...premiere(1, "2024-07-24", "2024-07-28"),
        leadInDays: 4,
      }),
    ).toMatchObject({ merged: false, blockReason: "premiere_title_season_conflict" });
    expect(await mergedInto(named, namedIds.orphanId)).toBeNull();
  });
});
