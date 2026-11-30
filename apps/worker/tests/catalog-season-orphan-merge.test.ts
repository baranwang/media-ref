import {
  areMediaSnapshotsCompatibleForAutoMerge,
  catalogEntrySeasonInTarget,
  claimDueJobs,
  completeJobWithFencing,
  enqueueJob,
  enqueuePendingEvidenceChecks,
  ensureReviewAgentUser,
  EVIDENCE_CHECK_JOB_TYPE,
  mergeMedia,
  MediaSyncError,
  placeCatalogEntrySeason,
  verifyAndAutoMergeDuplicateMedia,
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
  parentDouban: Array<{ id: string; season: number; episodeEnd: number | null }>;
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
  for (const d of s.parentDouban) await addDouban(parent.id, d.id, { ...d, baseline: "tmdb" });
  const orphanDouban = await addDouban(orphan.id, s.orphan.douban, {
    season: 1,
    episodeEnd: s.orphan.episodes,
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
